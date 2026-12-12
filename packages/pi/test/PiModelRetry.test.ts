import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	StreamOptions,
} from "@earendil-works/pi-ai"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { describe, expect, it } from "vitest"
import type { SettleUsageInput } from "../src/Pi/ModelUsageCalls.ts"
import {
	MODEL_RETRY_POLICY,
	modelRetryDelayMs,
	retryTransientModelFailures,
} from "../src/Pi/PiModelRetry.ts"
import { recordModelRequests } from "../src/Pi/PiModelUsage.ts"
import { providerFailureOf, withProviderStatus } from "../src/Providers/ProviderFailures.ts"
import { observedProviderFetch } from "../src/Providers/RequestObserver.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

type Step =
	| {
			readonly kind: "http"
			readonly status: number
			readonly message: string
			readonly retryAfter?: string
	  }
	| { readonly kind: "reply"; readonly text: string }
	| { readonly kind: "partial"; readonly text: string }

const base = makeScriptedPiModels(() => Promise.reject(new Error("unused")))
const model = base.getModel("openai", "gpt-4.1")
if (model === undefined) {
	throw new Error("Expected openai/gpt-4.1 in the test catalog.")
}

const failed = (
	from: Model<Api>,
	errorMessage: string,
	content: AssistantMessage["content"] = [],
) => ({
	...makeAssistantReply(from, null, "", 0, 0),
	content,
	stopReason: "error" as const,
	errorMessage,
})

const run = async (
	steps: ReadonlyArray<Step>,
	options: { readonly baseDelayMs?: number; readonly signal?: AbortSignal } = {},
) => {
	const requests: Array<number> = []
	const settled: Array<SettleUsageInput> = []
	const events: Array<AssistantMessageEvent["type"]> = []
	const respond = (from: Model<Api>, streamOptions: StreamOptions | undefined) => {
		const output = createAssistantMessageEventStream()
		const step = steps[requests.length] ?? { kind: "reply", text: "unscripted" }
		requests.push(Date.now())
		void (async () => {
			const send: typeof fetch = () =>
				Promise.resolve(
					step.kind === "http"
						? new Response(JSON.stringify({ error: { message: step.message } }), {
								status: step.status,
								headers: step.retryAfter === undefined ? {} : { "retry-after": step.retryAfter },
							})
						: new Response("data: {}\n\n", { status: 200 }),
				)
			await observedProviderFetch(streamOptions, send)("https://provider.test/v1/responses")
			if (step.kind === "http") {
				const message = failed(from, `${step.status} ${step.message}`)
				output.push({ type: "error", reason: "error", error: message })
				return
			}
			const reply = makeAssistantReply(from, null, step.text, 20, 5)
			const ending: Array<AssistantMessageEvent> =
				step.kind === "partial"
					? [{ type: "error", reason: "error", error: failed(from, "terminated", reply.content) }]
					: [
							{ type: "text_end", contentIndex: 0, content: step.text, partial: reply },
							{ type: "done", reason: "stop", message: reply },
						]
			const streamed: Array<AssistantMessageEvent> = [
				{ type: "start", partial: { ...reply, content: [] } },
				{ type: "text_start", contentIndex: 0, partial: reply },
				{ type: "text_delta", contentIndex: 0, delta: step.text, partial: reply },
				...ending,
			]
			for (const event of streamed) {
				output.push(event)
			}
		})()
		return output
	}
	const models = retryTransientModelFailures(
		recordModelRequests(
			{
				...base,
				stream: (from, _context, streamOptions) => respond(from, streamOptions),
				streamSimple: (from, _context, streamOptions) => respond(from, streamOptions),
			},
			"sess_retry",
			() => 1,
			() => ({ type: "catalog", source: "test", explicitlyFree: false }),
			{
				begin: () => Promise.resolve(),
				settle: (input) => {
					settled.push(input)
					return Promise.resolve()
				},
			},
		),
		{ ...MODEL_RETRY_POLICY, baseDelayMs: options.baseDelayMs ?? 1, random: () => 0.5 },
	)
	const started = Date.now()
	const source = models.streamSimple(
		model,
		{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
		options.signal === undefined ? {} : { signal: options.signal },
	)
	for await (const event of source) {
		events.push(event.type)
	}
	return {
		message: await source.result(),
		requests,
		settled,
		events,
		elapsed: Date.now() - started,
	}
}

describe("retryTransientModelFailures", () => {
	it("retries a 503 and records the answer's usage once", async () => {
		const result = await run([
			{ kind: "http", status: 503, message: "Service unavailable" },
			{ kind: "reply", text: "Recovered." },
		])
		expect(result.message.stopReason).toBe("stop")
		expect(result.message.content).toEqual([{ type: "text", text: "Recovered." }])
		expect(result.requests).toHaveLength(2)
		expect(result.events).toEqual(["start", "text_start", "text_delta", "text_end", "done"])
		expect(
			result.settled.map(({ usage_known, input_tokens, output_tokens }) => ({
				usage_known,
				input_tokens,
				output_tokens,
			})),
		).toEqual([
			{ usage_known: false, input_tokens: 0, output_tokens: 0 },
			{ usage_known: true, input_tokens: 20, output_tokens: 5 },
		])
	})

	it("waits as long as a 429's Retry-After asks", async () => {
		const result = await run([
			{ kind: "http", status: 429, message: "Rate limit reached", retryAfter: "1" },
			{ kind: "reply", text: "Done." },
		])
		expect(result.message.stopReason).toBe("stop")
		expect(result.requests).toHaveLength(2)
		const [first = 0, second = 0] = result.requests
		expect(second - first).toBeGreaterThanOrEqual(1000)
	})

	it("does not retry a rejected key", async () => {
		const result = await run([
			{ kind: "http", status: 401, message: "Incorrect API key provided" },
			{ kind: "reply", text: "Unreachable." },
		])
		expect(result.requests).toHaveLength(1)
		expect(result.message.stopReason).toBe("error")
		expect(providerFailureOf(result.message)).toMatchObject({
			error_type: "model_authentication_error",
			retryable: false,
			message: "OpenAI returned 401: Incorrect API key provided",
		})
	})

	it("never sends a request again after it streamed output", async () => {
		const result = await run([
			{ kind: "partial", text: "Half an ans" },
			{ kind: "reply", text: "Unreachable." },
		])
		expect(result.requests).toHaveLength(1)
		expect(result.message.stopReason).toBe("error")
		expect(result.message.content).toEqual([{ type: "text", text: "Half an ans" }])
	})

	it("stops during the backoff when the turn is interrupted", async () => {
		const controller = new AbortController()
		const pending = run(
			[
				{ kind: "http", status: 503, message: "Service unavailable" },
				{ kind: "reply", text: "Unreachable." },
			],
			{ baseDelayMs: 60_000, signal: controller.signal },
		)
		setTimeout(() => controller.abort(), 50)
		const result = await pending
		expect(result.message.stopReason).toBe("aborted")
		expect(result.requests).toHaveLength(1)
		expect(result.elapsed).toBeLessThan(5000)
	})

	it("reports how many attempts failed once the retries run out", async () => {
		const result = await run([
			{ kind: "http", status: 503, message: "Service unavailable" },
			{ kind: "http", status: 502, message: "Bad gateway" },
			{ kind: "http", status: 503, message: "Service unavailable" },
			{ kind: "reply", text: "Unreachable." },
		])
		expect(result.requests).toHaveLength(3)
		expect(result.message.stopReason).toBe("error")
		expect(providerFailureOf(result.message)).toMatchObject({
			error_type: "model_request_failed_error",
			message: "OpenAI returned 503: Service unavailable (3 attempts)",
		})
		expect(result.settled.every(({ usage_known }) => !usage_known)).toBe(true)
	})
})

describe("modelRetryDelayMs", () => {
	const policy = { ...MODEL_RETRY_POLICY, random: () => 0.5 }
	const withStatus = (status: number, text: string, retryAfter?: number) => {
		const message = failed(model, `${status} ${text}`)
		withProviderStatus(message, status, retryAfter)
		return message
	}

	it.each([
		[500, "Internal server error"],
		[502, "Bad gateway"],
		[503, "Service unavailable"],
		[504, "Gateway timeout"],
		[522, "Connection timed out"],
		[523, "Origin is unreachable"],
		[529, "Overloaded"],
		[429, "Rate limit reached"],
	])("retries a %i", (status, text) => {
		expect(modelRetryDelayMs(withStatus(status, text), 1, policy)).toBe(750)
		expect(modelRetryDelayMs(withStatus(status, text), 2, policy)).toBe(1500)
		expect(modelRetryDelayMs(withStatus(status, text), 3, policy)).toBeUndefined()
	})

	it.each([
		[400, "Invalid request: unknown parameter"],
		[400, "Your input exceeds the context window of this model (context_length_exceeded)"],
		[401, "Incorrect API key provided"],
		[402, "Payment required"],
		[403, "Permission denied"],
		[404, "Model not found"],
		[429, "You exceeded your current quota (insufficient_quota)"],
	])("does not retry a %i: %s", (status, text) => {
		expect(modelRetryDelayMs(withStatus(status, text), 1, policy)).toBeUndefined()
	})

	it("retries a dropped connection but not a failure of Checkfu's own", () => {
		expect(modelRetryDelayMs(failed(model, "read ECONNRESET"), 1, policy)).toBe(750)
		expect(
			modelRetryDelayMs(
				failed(model, "Model usage could not be recorded. The request was stopped."),
				1,
				policy,
			),
		).toBeUndefined()
	})

	it("honours Retry-After up to its cap", () => {
		expect(modelRetryDelayMs(withStatus(429, "Rate limit reached", 3000), 1, policy)).toBe(3000)
		expect(
			modelRetryDelayMs(withStatus(429, "Rate limit reached", 120_000), 1, policy),
		).toBeUndefined()
	})
})
