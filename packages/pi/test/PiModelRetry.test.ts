import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	StreamOptions,
} from "@earendil-works/pi-ai"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { describe, expect, it, vi } from "vitest"
import { makeModelUsageRecorder } from "../src/Pi/ModelUsageCalls.ts"
import type { SettleUsageInput } from "../src/Pi/ModelUsageCalls.ts"
import {
	MODEL_RETRY_POLICY,
	modelRetryDelayMs,
	retryTransientModelFailures,
} from "../src/Pi/PiModelRetry.ts"
import type { BackupModels } from "../src/Pi/PiModelRetry.ts"
import { withStreamLoopGuard } from "../src/Pi/RunValidation.ts"
import { recordModelRequests } from "../src/Pi/PiModelUsage.ts"
import {
	providerFailureOf,
	retryAfterMs,
	withProviderFailure,
	withProviderStatus,
} from "../src/Providers/ProviderFailures.ts"
import { observedProviderFetch } from "../src/Providers/RequestObserver.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

type Step =
	| {
			readonly kind: "http"
			readonly status: number
			readonly message: string
			readonly retryAfter?: string
			readonly body?: ReadableStream<Uint8Array>
	  }
	| { readonly kind: "reply"; readonly text: string; readonly prefix?: string }
	/** The request is refused before any send, as a blocked endpoint is. */
	| { readonly kind: "unsent"; readonly message: string; readonly before?: () => void }
	| { readonly kind: "partial"; readonly text: string }
	/** Nothing at all until the idle limit ends the stream. */
	| { readonly kind: "silent" }
	/** Text, and then nothing until the idle limit ends the stream. */
	| { readonly kind: "silent-after"; readonly text: string }
	// The provider's SDK sends again after a rejection, as a thread fallback does, and the one-send guard refuses.
	| {
			readonly kind: "rejected-then-resent"
			readonly status: number
			readonly message: string
			readonly errorType: string
			readonly requestId: string
	  }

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

const idled = (from: Model<Api>, content: AssistantMessage["content"]) => {
	const message = failed(from, "", content)
	withProviderFailure(message, {
		error_type: "model_stream_idle",
		retryable: false,
		message: "Nothing came.",
	})
	return message
}

const run = async (
	steps: ReadonlyArray<Step>,
	options: {
		readonly baseDelayMs?: number
		readonly signal?: AbortSignal
		/** Answer one call first, so the session has had a successful model call. */
		readonly warm?: boolean
		/**
		 * The session's answer to a request, "lost" when it cannot be reached and "earlier release" when it does not say
		 * whether a spend cap applies. Admits every request without a cap by default.
		 */
		readonly begin?: () => "admitted" | "capped" | "earlier release" | "refused" | "lost" | "ended"
		readonly turn?: () => number
		readonly backups?: BackupModels
	} = {},
) => {
	const requests: Array<number> = []
	let calls = 0
	const settled: Array<SettleUsageInput> = []
	const events: Array<AssistantMessageEvent["type"]> = []
	const respond = (from: Model<Api>, streamOptions: StreamOptions | undefined) => {
		const output = createAssistantMessageEventStream()
		const step = steps[calls++] ?? { kind: "reply", text: "unscripted" }
		requests.push(Date.now())
		void (async () => {
			if (step.kind === "unsent") {
				step.before?.()
				output.push({ type: "error", reason: "error", error: failed(from, step.message) })
				return
			}
			const send: typeof fetch = () =>
				Promise.resolve(
					step.kind === "http"
						? new Response(step.body ?? JSON.stringify({ error: { message: step.message } }), {
								status: step.status,
								headers: step.retryAfter === undefined ? {} : { "retry-after": step.retryAfter },
							})
						: step.kind === "rejected-then-resent"
							? new Response(
									JSON.stringify({
										type: "error",
										error: { type: step.errorType, message: step.message },
									}),
									{ status: step.status, headers: { "request-id": step.requestId } },
								)
							: new Response("data: {}\n\n", { status: 200 }),
				)
			const observed = observedProviderFetch(streamOptions, send)
			await observed("https://provider.test/v1/responses")
			if (step.kind === "rejected-then-resent") {
				const refusal = await observed("https://provider.test/v1/responses").then(
					() => "sent twice",
					(error: unknown) => (error instanceof Error ? error.message : String(error)),
				)
				output.push({
					type: "error",
					reason: "error",
					error: failed(from, `Connection error.: ${refusal}`),
				})
				return
			}
			if (step.kind === "silent") {
				output.push({ type: "error", reason: "error", error: idled(from, []) })
				return
			}
			if (step.kind === "http") {
				const message = failed(from, `${step.status} ${step.message}`)
				output.push({ type: "error", reason: "error", error: message })
				return
			}
			const reply = makeAssistantReply(from, null, step.text, 20, 5)
			const ending: Array<AssistantMessageEvent> =
				step.kind === "silent-after"
					? [{ type: "error", reason: "error", error: idled(from, reply.content) }]
					: step.kind === "partial"
						? [{ type: "error", reason: "error", error: failed(from, "terminated", reply.content) }]
						: [
								{ type: "text_end", contentIndex: 0, content: step.text, partial: reply },
								{ type: "done", reason: "stop", message: reply },
							]
			const streamed: Array<AssistantMessageEvent> = [
				{ type: "start", partial: { ...reply, content: [] } },
				{ type: "text_start", contentIndex: 0, partial: reply },
				...(step.kind === "reply" && step.prefix !== undefined
					? [{ type: "text_delta" as const, contentIndex: 0, delta: step.prefix, partial: reply }]
					: []),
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
			withStreamLoopGuard({
				...base,
				stream: (from, _context, streamOptions) => respond(from, streamOptions),
				streamSimple: (from, _context, streamOptions) => respond(from, streamOptions),
			}),
			"sess_retry",
			options.turn ?? (() => 1),
			() => ({ type: "catalog", source: "test", explicitlyFree: false }),
			makeModelUsageRecorder({
				begin: async () => {
					const answer = options.begin?.() ?? "admitted"
					if (answer === "lost") {
						throw new Error("The Durable Object was reset.")
					}
					return answer === "ended"
						? { ok: false as const, turn_ended: true as const }
						: answer === "refused"
							? { ok: false as const }
							: answer === "earlier release"
								? { ok: true as const }
								: { ok: true as const, capped: answer === "capped" }
				},
				settle: (input) => {
					settled.push(input)
					return Promise.resolve({ ok: true as const })
				},
			}),
		),
		"sess_retry",
		{ ...MODEL_RETRY_POLICY, baseDelayMs: options.baseDelayMs ?? 1, random: () => 0.5 },
		options.backups,
	)
	const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] }
	if (options.warm === true) {
		await models.streamSimple(model, context, {}).result()
		requests.length = 0
		settled.length = 0
	}
	const started = Date.now()
	const source = models.streamSimple(
		model,
		context,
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

const settleWithin = <T>(promise: Promise<T>, label: string, ms = 500): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(`timed out waiting for ${label}`))
		}, ms)
		promise.then(
			(value) => {
				clearTimeout(timer)
				resolve(value)
			},
			(error: unknown) => {
				clearTimeout(timer)
				reject(error instanceof Error ? error : new Error(String(error)))
			},
		)
	})

const waitTick = (ms = 20): Promise<void> =>
	new Promise<void>((resolve) => {
		setTimeout(() => {
			resolve()
		}, ms)
	})

describe("retryTransientModelFailures", () => {
	it("settles a request that was never sent at no cost, and one lost in flight as unknown", async () => {
		const refused = await run([{ kind: "unsent", message: "Refusing request to this endpoint." }])
		expect(refused.message.errorMessage).toBe("Refusing request to this endpoint.")
		expect(refused.settled).toMatchObject([
			{ usage_known: true, cost: { type: "cancelled_before_dispatch", micro_usd: 0 } },
		])
		const lost = await run([{ kind: "partial", text: "cut" }])
		expect(lost.settled).toMatchObject([
			{ usage_known: false, cost: { type: "unknown", micro_usd: null } },
		])
	})

	it.each([504, 520, 522, 524, 527])(
		"keeps the cost of a %i unknown: the model may have answered behind the gateway",
		async (status) => {
			const result = await run([
				{ kind: "http", status, message: "Timed out" },
				{ kind: "reply", text: "Recovered." },
			])
			expect(result.settled).toMatchObject([
				{ usage_known: false, cost: { type: "unknown", micro_usd: null } },
				{ usage_known: true },
			])
		},
	)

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
			{ usage_known: true, input_tokens: 0, output_tokens: 0 },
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

	it("settles a stalled diagnostic once and retains Retry-After", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("sk-live-abcdef123456"))
			},
		})
		vi.useFakeTimers()
		try {
			const pending = run([
				{ kind: "http", status: 429, message: "Rate limit reached", retryAfter: "1", body },
				{ kind: "reply", text: "Done." },
			])
			await vi.advanceTimersByTimeAsync(2500)
			const result = await pending
			expect(result.requests).toHaveLength(2)
			expect(result.settled).toHaveLength(2)
			expect(result.elapsed).toBeGreaterThanOrEqual(1000)
			expect(warn).toHaveBeenCalledWith(
				"pi model response failed",
				expect.objectContaining({ status: 429 }),
			)
			expect(warn).toHaveBeenCalledWith(
				"pi model request retry",
				expect.objectContaining({ session_id: "sess_retry", status: 429 }),
			)
			expect(JSON.stringify(warn.mock.calls)).not.toContain("abcdef123456")
			expect(vi.getTimerCount()).toBe(0)
		} finally {
			warn.mockRestore()
			vi.useRealTimers()
		}
	})

	it.each([400, 500])(
		"neither repeats a conversation that does not fit nor gives it to a backup model (%i)",
		async (status) => {
			const moved: Array<string> = []
			const message = "Your input exceeds the context window of this model."
			const result = await run(
				[
					{ kind: "reply", text: "Earlier." },
					{ kind: "http", status, message },
					{ kind: "reply", text: "Unreachable." },
				],
				{
					warm: true,
					backups: {
						current: (from) => from,
						after: (from) => ({ ...from, id: "backup" }),
						moved: (_from, to) => {
							moved.push(to.id)
						},
					},
				},
			)
			expect(result.requests).toHaveLength(1)
			expect(moved).toEqual([])
			expect(result.message.stopReason).toBe("error")
		},
	)

	it.each([
		{ retryAfter: "11", asked: ["gpt-4.1", "backup"], waited: 0 },
		{ retryAfter: "10", asked: ["gpt-4.1", "gpt-4.1"], waited: 10_000 },
	])(
		"moves to a backup at once when a provider asks to wait longer than ten seconds ($retryAfter s)",
		async ({ retryAfter, asked, waited }) => {
			vi.useFakeTimers()
			try {
				const moved: Array<string> = []
				const pending = run(
					[
						{ kind: "http", status: 429, message: "Slow down", retryAfter },
						{ kind: "reply", text: "Done." },
					],
					{
						backups: {
							current: (from) => from,
							after: (from) => (from.id === "backup" ? undefined : { ...from, id: "backup" }),
							moved: (_from, to) => {
								moved.push(to.id)
							},
						},
					},
				)
				await vi.advanceTimersByTimeAsync(20_000)
				const { requests, message } = await pending
				expect(message.content).toEqual([{ type: "text", text: "Done." }])
				expect(["gpt-4.1", message.model]).toEqual(asked)
				expect(moved).toEqual(asked.includes("backup") ? ["backup"] : [])
				expect((requests[1] ?? 0) - (requests[0] ?? 0)).toBe(waited)
			} finally {
				vi.useRealTimers()
			}
		},
	)

	it("does not retry a rejected key", async () => {
		const result = await run(
			[
				{ kind: "reply", text: "Earlier." },
				{ kind: "http", status: 401, message: "Incorrect API key provided" },
				{ kind: "reply", text: "Unreachable." },
			],
			{ warm: true },
		)
		expect(result.requests).toHaveLength(1)
		expect(result.message.stopReason).toBe("error")
		expect(providerFailureOf(result.message)).toMatchObject({
			error_type: "model_authentication_error",
			retryable: false,
			message: "OpenAI returned 401: Incorrect API key provided",
		})
	})

	it.each([
		["900", "OpenAI returned 429: Slow down (asks to wait 15 minutes)"],
		["10800", "OpenAI returned 429: Slow down (asks to wait 3 hours)"],
	])(
		"says how long a provider asks to wait when it is not waited for (%s s)",
		async (retryAfter, message) => {
			const result = await run([{ kind: "http", status: 429, message: "Slow down", retryAfter }])
			expect(result.requests).toHaveLength(1)
			expect(providerFailureOf(result.message).message).toBe(message)
		},
	)

	it.each([
		"terminated",
		"Network connection lost.",
		"Stream ended without finish_reason",
		"Anthropic stream ended before message_stop",
		"OpenAI Responses stream ended before a terminal response event",
	])("says that an answer broke off (%s)", (errorMessage) => {
		expect(providerFailureOf(failed(model, errorMessage))).toEqual({
			error_type: "model_request_failed_error",
			retryable: true,
			message: `OpenAI's answer broke off before it was complete: ${errorMessage}`,
		})
	})

	it.each([
		{ capped: false, loops: 2, attempts: 3, success: true },
		{ capped: false, loops: 3, attempts: 3, success: false },
		{ capped: true, loops: 1, attempts: 1, success: false },
	])(
		"meters each first-block loop and retries at most twice (loops=$loops, capped=$capped)",
		async ({ capped, loops, attempts, success }) => {
			const loop = {
				kind: "reply" as const,
				text: "Let me reconsider this exact reasoning step again. ".repeat(20),
			}
			const result = await run(
				[...Array.from({ length: loops }, () => loop), { kind: "reply", text: "Recovered." }],
				{ begin: () => (capped ? "capped" : "admitted") },
			)
			expect(result.requests).toHaveLength(attempts)
			expect(result.settled).toMatchObject(
				Array.from({ length: attempts }, () => ({ input_tokens: 20, output_tokens: 5 })),
			)
			expect(result.message.stopReason).toBe(success ? "stop" : "error")
			expect(result.events).toEqual(
				success ? ["start", "text_start", "text_delta", "text_end", "done"] : ["start", "error"],
			)
		},
	)

	it("stops a loop after visible text without replaying the request", async () => {
		const result = await run([
			{
				kind: "reply",
				prefix: "The answer is ",
				text: "Let me reconsider this exact reasoning step again. ".repeat(20),
			},
			{ kind: "reply", text: "Unreachable." },
		])
		expect(result.requests).toHaveLength(1)
		expect(result.events).toEqual(["start", "text_start", "text_delta", "error"])
		expect(result.settled).toMatchObject([{ input_tokens: 20, output_tokens: 5 }])
	})

	it.each(["partial", "silent-after"] as const)(
		"never sends a request again after it streamed output (%s)",
		async (kind) => {
			const result = await run([
				{ kind, text: "Half an ans" },
				{ kind: "reply", text: "Unreachable." },
			])
			expect(result.requests).toHaveLength(1)
			expect(result.message.stopReason).toBe("error")
			expect(result.message.content).toEqual([{ type: "text", text: "Half an ans" }])
		},
	)

	it.each([
		["admitted", false, 2],
		["admitted", true, 2],
		["capped", false, 1],
		["capped", true, 1],
		["earlier release", false, 1],
		["earlier release", true, 1],
	] as const)(
		"after a silent request that the session answered with %s (backup: %s), sends %i in all",
		async (answer, backup, sent) => {
			const moved: Array<string> = []
			const result = await run([{ kind: "silent" }, { kind: "reply", text: "Answered." }], {
				begin: () => answer,
				...(backup
					? {
							backups: {
								current: (from) => from,
								after: (from) => (moved.length === 0 ? { ...from, id: "backup" } : undefined),
								moved: (_from, to) => {
									moved.push(to.id)
								},
							},
						}
					: {}),
			})
			expect(result.requests).toHaveLength(sent)
			expect(result.settled).toHaveLength(sent)
			expect(moved).toEqual(backup && sent === 2 ? ["backup"] : [])
			if (sent === 1) {
				expect(providerFailureOf(result.message)).toMatchObject({
					error_type: "model_stream_idle",
					message: "Nothing came.",
				})
			} else {
				expect(result.message.content).toEqual([{ type: "text", text: "Answered." }])
			}
		},
	)

	it.each([504, 522])(
		"sends nothing after a %i under a spend cap, not even to a backup, because its cost is unknown",
		async (status) => {
			const moved: Array<string> = []
			const result = await run(
				[
					{ kind: "http", status, message: "Timed out" },
					{ kind: "reply", text: "Answered." },
				],
				{
					begin: () => "capped",
					backups: {
						current: (from) => from,
						after: (from) => ({ ...from, id: "backup" }),
						moved: (_from, to) => {
							moved.push(to.id)
						},
					},
				},
			)
			expect(result.requests).toHaveLength(1)
			expect(moved).toEqual([])
			expect(providerFailureOf(result.message)).toMatchObject({
				error_type: "model_request_failed_error",
				message: `OpenAI returned ${status}: Timed out`,
			})
		},
	)

	it.each([503, 521, 523, 525, 526, 530])(
		"still retries a %i under a spend cap",
		async (status) => {
			const result = await run(
				[
					{ kind: "http", status, message: "Service unavailable" },
					{ kind: "reply", text: "Answered." },
				],
				{ begin: () => "capped" },
			)
			expect(result.requests).toHaveLength(2)
			expect(result.message.content).toEqual([{ type: "text", text: "Answered." }])
		},
	)

	it("waits for a session it cannot reach, on the same model, and sends the request once", async () => {
		const answers = ["lost", "lost", "lost", "admitted"] as const
		let asked = 0
		const moved: Array<string> = []
		const result = await run([{ kind: "reply", text: "Answered." }], {
			begin: () => answers[asked++] ?? "admitted",
			backups: {
				current: (from) => from,
				after: (from) => from,
				moved: (from) => {
					moved.push(from.id)
				},
			},
		})
		expect(result.message.content).toEqual([{ type: "text", text: "Answered." }])
		expect(asked).toBe(4)
		expect(result.requests).toHaveLength(1)
		expect(result.settled).toHaveLength(1)
		expect(moved).toEqual([])
	})

	it("does not blame the model when the session stays out of reach", async () => {
		const result = await run([], { begin: () => "lost" })
		expect(result.requests).toEqual([])
		expect(providerFailureOf(result.message)).toMatchObject({
			error_type: "harness_unavailable",
			message: "The session could not be reached, so the model request was not sent. (9 attempts)",
		})
	})

	it("asks once when the session refuses the request", async () => {
		let asked = 0
		const result = await run([], {
			begin: () => {
				asked++
				return "refused"
			},
		})
		expect(asked).toBe(1)
		expect(result.requests).toEqual([])
		expect(result.message.stopReason).toBe("error")
	})

	it("stops, and does not ask again, when the session says that the turn is over", async () => {
		let asked = 0
		const result = await run([], {
			begin: () => {
				asked++
				return "ended"
			},
		})
		expect(asked).toBe(1)
		expect(result.requests).toEqual([])
		expect(result.message).toMatchObject({
			stopReason: "aborted",
			errorMessage: "The model request's turn has ended.",
		})
	})

	it.each(["while the session is asked", "before the request is sent"])(
		"stops at no cost when the next turn starts %s",
		async (when) => {
			let turn = 1
			const early = when === "while the session is asked"
			const result = await run(
				[
					{
						kind: "unsent",
						message: "Connection error.",
						before: () => {
							turn = 2
						},
					},
				],
				{
					turn: () => turn,
					begin: () => {
						turn = early ? 2 : 1
						return "admitted"
					},
				},
			)
			expect(result.requests).toHaveLength(early ? 0 : 1)
			expect(result.message).toMatchObject({
				stopReason: "aborted",
				errorMessage: "The model request's turn has ended.",
			})
			expect(result.settled).toMatchObject([
				{ usage_known: true, cost: { type: "cancelled_before_dispatch", micro_usd: 0 } },
			])
		},
	)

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

	it("stops waiting for a session out of reach when the turn is interrupted", async () => {
		const controller = new AbortController()
		let asked = 0
		const pending = run([{ kind: "reply", text: "Unreachable." }], {
			baseDelayMs: 60_000,
			signal: controller.signal,
			begin: () => {
				asked++
				return "lost"
			},
		})
		setTimeout(() => controller.abort(), 50)
		const result = await pending
		expect(result.message.stopReason).toBe("aborted")
		expect(asked).toBe(1)
		expect(result.requests).toEqual([])
		expect(result.elapsed).toBeLessThan(5000)
	})

	it("retries a 404 once when the session was answered before, and answers the turn", async () => {
		const result = await run(
			[
				{ kind: "reply", text: "Earlier." },
				{ kind: "http", status: 404, message: "Not found" },
				{ kind: "reply", text: "Recovered." },
			],
			{ warm: true },
		)
		expect(result.message.stopReason).toBe("stop")
		expect(result.message.content).toEqual([{ type: "text", text: "Recovered." }])
		expect(result.requests).toHaveLength(2)
	})

	it("does not retry a 404 on a session that was never answered", async () => {
		const result = await run([
			{ kind: "http", status: 404, message: "Not found" },
			{ kind: "reply", text: "Unreachable." },
		])
		expect(result.requests).toHaveLength(1)
		expect(result.message.stopReason).toBe("error")
	})

	it("retries a 404 only once", async () => {
		const result = await run(
			[
				{ kind: "reply", text: "Earlier." },
				{ kind: "http", status: 404, message: "Not found" },
				{ kind: "http", status: 404, message: "Not found" },
				{ kind: "reply", text: "Unreachable." },
			],
			{ warm: true },
		)
		expect(result.requests).toHaveLength(2)
		expect(providerFailureOf(result.message)).toMatchObject({
			message: "OpenAI returned 404: Not found (2 attempts)",
		})
	})

	it("keeps the provider's text when the SDK's second send is refused", async () => {
		const rejected = {
			kind: "rejected-then-resent",
			status: 404,
			message: "thread not found",
			errorType: "not_found_error",
			requestId: "req_011CZ",
		} as const
		const result = await run([rejected, rejected])
		expect(result.requests).toHaveLength(1)
		expect(result.message.stopReason).toBe("error")
		const failure = providerFailureOf(result.message)
		expect(failure.message).toBe("OpenAI returned 404: thread not found")
		expect(result.message.errorMessage).not.toContain("already been sent")
	})

	it("ends with the provider's text, not the guard's, after two refused resends", async () => {
		const rejected = {
			kind: "rejected-then-resent",
			status: 404,
			message: "thread not found",
			errorType: "not_found_error",
			requestId: "req_011CZ",
		} as const
		const result = await run([{ kind: "reply", text: "Earlier." }, rejected, rejected], {
			warm: true,
		})
		expect(result.requests).toHaveLength(2)
		expect(providerFailureOf(result.message).message).toBe(
			"OpenAI returned 404: thread not found (2 attempts)",
		)
		expect(JSON.stringify(result.message)).not.toContain("already been sent")
	})

	it("logs a failed response's status, error type, message and request id, redacted", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			await run([
				{
					kind: "rejected-then-resent",
					status: 404,
					message: "model: sk-live-abcdef123456 was not found",
					errorType: "not_found_error",
					requestId: "req_011CZ",
				},
			])
			const line = warn.mock.calls.find(([message]) => message === "pi model response failed")
			expect(line).toBeDefined()
			expect(line?.[1]).toEqual({
				session_id: "sess_retry",
				turn: 1,
				provider: "openai",
				model: "gpt-4.1",
				status: 404,
				provider_error_type: "not_found_error",
				message: "model: [redacted] was not found",
				request_id: "req_011CZ",
			})
		} finally {
			warn.mockRestore()
		}
	})

	it("reports how many attempts failed once the retries run out", async () => {
		const result = await run([
			...Array.from({ length: 8 }, () => ({
				kind: "http" as const,
				status: 502,
				message: "Bad gateway",
			})),
			{ kind: "http", status: 503, message: "Service unavailable" },
			{ kind: "reply", text: "Unreachable." },
		])
		expect(result.requests).toHaveLength(9)
		expect(result.message.stopReason).toBe("error")
		expect(providerFailureOf(result.message)).toMatchObject({
			error_type: "model_request_failed_error",
			message: "OpenAI returned 503: Service unavailable (9 attempts)",
		})
		expect(
			result.settled.every(({ usage_known, cost }) => usage_known && cost.micro_usd === 0),
		).toBe(true)
	})

	it("settles with an error AssistantMessage without unhandled rejections when start throws synchronously", async () => {
		const unhandled: Array<unknown> = []
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason)
		}
		process.on("unhandledRejection", onUnhandled)
		try {
			const retried = retryTransientModelFailures(
				{
					...base,
					streamSimple: () => {
						throw new Error("sync start boom")
					},
					stream: () => {
						throw new Error("sync stream boom")
					},
				},
				"sess_retry",
				{ ...MODEL_RETRY_POLICY, baseDelayMs: 1, random: () => 0.5 },
			)
			const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] }
			const stream = retried.streamSimple(model, context, {})
			const events: Array<AssistantMessageEvent> = []
			const settle = (async () => {
				for await (const event of stream) {
					events.push(event)
				}
				return stream.result()
			})()
			const message = await settleWithin(settle, "streamSimple to settle")
			expect(message.stopReason).toBe("error")
			expect(message.errorMessage).toBe("sync start boom")
			expect(message.provider).toBe(model.provider)
			expect(message.model).toBe(model.id)
			expect(message.api).toBe(model.api)
			expect(events.map((event) => event.type)).toEqual(["error"])

			const direct = await settleWithin(retried.complete(model, context, {}), "complete to settle")
			expect(direct.stopReason).toBe("error")
			expect(direct.errorMessage).toBe("sync stream boom")

			await waitTick()
			expect(unhandled).toEqual([])
		} finally {
			process.off("unhandledRejection", onUnhandled)
		}
	})

	it("settles with an error AssistantMessage without unhandled rejections when the upstream iterator rejects", async () => {
		const unhandled: Array<unknown> = []
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason)
		}
		process.on("unhandledRejection", onUnhandled)
		try {
			const rejectingStream = (message: string): AssistantMessageEventStream => {
				const fake: Pick<AssistantMessageEventStream, typeof Symbol.asyncIterator | "result"> = {
					[Symbol.asyncIterator]: () => ({
						next: () => Promise.reject(new Error(message)),
					}),
					result: () => Promise.reject(new Error(message)),
				}
				return fake as AssistantMessageEventStream
			}
			const retried = retryTransientModelFailures(
				{
					...base,
					streamSimple: () => rejectingStream("async iterator boom"),
					stream: () => rejectingStream("raw iterator boom"),
				},
				"sess_retry",
				{ ...MODEL_RETRY_POLICY, baseDelayMs: 1, random: () => 0.5 },
			)
			const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] }
			const stream = retried.streamSimple(model, context, {})
			const message = await settleWithin(stream.result(), "rejecting streamSimple")
			expect(message.stopReason).toBe("error")
			expect(message.errorMessage).toBe("async iterator boom")
			expect(message.provider).toBe(model.provider)
			expect(message.model).toBe(model.id)

			const completeResult = await settleWithin(
				retried.completeSimple(model, context, {}),
				"completeSimple",
			)
			expect(completeResult.stopReason).toBe("error")
			expect(completeResult.errorMessage).toBe("async iterator boom")

			const rawResult = await settleWithin(
				retried.stream(model, context, {}).result(),
				"rejecting stream",
			)
			expect(rawResult.stopReason).toBe("error")
			expect(rawResult.errorMessage).toBe("raw iterator boom")

			await waitTick()
			expect(unhandled).toEqual([])
		} finally {
			process.off("unhandledRejection", onUnhandled)
		}
	})

	it("preserves an already-emitted terminal event if iterator cleanup throws and settles empty streams", async () => {
		const unhandled: Array<unknown> = []
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason)
		}
		process.on("unhandledRejection", onUnhandled)
		try {
			const reply = makeAssistantReply(model, null, "Completed before teardown failure", 12, 4)
			const doneThenThrow = (): AssistantMessageEventStream => {
				let step = 0
				const fake: Pick<AssistantMessageEventStream, typeof Symbol.asyncIterator | "result"> = {
					[Symbol.asyncIterator]: () => ({
						next: () => {
							step += 1
							if (step === 1) {
								return Promise.resolve({
									value: { type: "done", reason: "stop", message: reply },
									done: false,
								})
							}
							return Promise.reject(new Error("post-done teardown failure"))
						},
					}),
					result: () => Promise.resolve(reply),
				}
				return fake as AssistantMessageEventStream
			}
			const emptyStream = (): AssistantMessageEventStream => {
				const stream = createAssistantMessageEventStream()
				stream.end()
				return stream
			}
			const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 0 }] }

			const retriedDone = retryTransientModelFailures(
				{
					...base,
					streamSimple: () => doneThenThrow(),
				},
				"sess_retry",
				{ ...MODEL_RETRY_POLICY, baseDelayMs: 1, random: () => 0.5 },
			)
			const doneStream = retriedDone.streamSimple(model, context, {})
			const events: Array<AssistantMessageEvent["type"]> = []
			for await (const event of doneStream) {
				events.push(event.type)
			}
			const doneMessage = await doneStream.result()
			expect(events).toEqual(["done"])
			expect(doneMessage.stopReason).toBe("stop")
			expect(doneMessage.content).toEqual([
				{ type: "text", text: "Completed before teardown failure" },
			])

			const retriedEmpty = retryTransientModelFailures(
				{
					...base,
					streamSimple: () => emptyStream(),
				},
				"sess_retry",
				{ ...MODEL_RETRY_POLICY, baseDelayMs: 1, random: () => 0.5 },
			)
			const emptyMessage = await settleWithin(
				retriedEmpty.streamSimple(model, context, {}).result(),
				"empty stream",
			)
			expect(emptyMessage.stopReason).toBe("error")

			await waitTick()
			expect(unhandled).toEqual([])
		} finally {
			process.off("unhandledRejection", onUnhandled)
		}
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
		expect(modelRetryDelayMs(withStatus(status, text), 8, policy)).toBe(45_000)
		expect(modelRetryDelayMs(withStatus(status, text), 9, policy)).toBeUndefined()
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
		expect(modelRetryDelayMs(withStatus(429, "Rate limit reached", 90_000), 3, policy)).toBe(90_000)
		expect(
			modelRetryDelayMs(withStatus(429, "Rate limit reached", 300_001), 1, policy),
		).toBeUndefined()
	})
})

describe("a failed provider answer", () => {
	const QUOTA = "You exceeded your current quota, please check your plan and billing details."
	interface ProviderError {
		readonly type?: string
		readonly code?: string | number
		readonly status?: string
		readonly message: string
		readonly param?: string | undefined
	}
	const body = (status: number, error: ProviderError) => `${status} ${JSON.stringify({ error })}`
	const answered = (status: number, errorMessage: string, errorType?: string) => {
		const message = failed(model, errorMessage)
		withProviderStatus(message, status, undefined, errorType)
		return providerFailureOf(message)
	}

	it("is named by the provider's own error type before the words of its message", () => {
		expect(answered(429, `429 ${QUOTA}`, "insufficient_quota")).toMatchObject({
			error_type: "billing_error",
			retryable: false,
		})
		expect(
			answered(
				429,
				body(429, { type: "rate_limit_error", code: "insufficient_quota", message: "Limited." }),
			),
		).toMatchObject({ error_type: "billing_error", retryable: false })
		for (const error of [
			{ code: 429, message: QUOTA, status: "RESOURCE_EXHAUSTED" },
			{ type: "tokens", code: "rate_limit_exceeded", message: `Limit reached. ${QUOTA}` },
		]) {
			expect(answered(429, body(429, error))).toMatchObject({
				error_type: "model_rate_limited_error",
				retryable: true,
			})
		}
	})

	it("takes billing words from the provider's message only, and not from a name it quotes", () => {
		const invalid = (message: string, param?: string) =>
			answered(400, body(400, { type: "invalid_request_error", message, param })).error_type
		expect(invalid("tools.0.input_schema: not a valid schema", "tools.0.billing")).toBe(
			"model_request_failed_error",
		)
		expect(invalid("Invalid schema for function 'billing_lookup'.")).toBe(
			"model_request_failed_error",
		)
		expect(invalid("Your credit balance is too low. Go to Plans & Billing to add credits.")).toBe(
			"billing_error",
		)
	})

	const WAITS: ReadonlyArray<readonly [Record<string, string>, number | undefined]> = [
		[{ "retry-after": "2" }, 2000],
		[{ "retry-after": "1.5" }, 1500],
		[{ "retry-after-ms": "250", "retry-after": "9" }, 250],
		[{ "retry-after": "Wed, 21 Oct 2015 07:28:10 GMT" }, 10_000],
		[{ "retry-after": "-1" }, undefined],
		[{ "retry-after": "soon" }, undefined],
		[{}, undefined],
	]
	it.each(WAITS)("asks to wait as its headers %j say", (headers, wait) => {
		const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT")
		expect(retryAfterMs(new Headers(headers), now)).toBe(wait)
	})
})
