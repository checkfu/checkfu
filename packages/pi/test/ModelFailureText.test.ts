import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry, mapUnansweredToError } from "../src/Pi/PiRefusals.ts"
import { settleProviderFailure, withProviderStatus } from "../src/Providers/ProviderFailures.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const model = makeScriptedPiModels(() => Promise.reject(new Error("unused"))).getModel(
	"openai",
	"gpt-4.1",
)
if (model === undefined) {
	throw new Error("Expected openai/gpt-4.1 in the test catalog.")
}

const failure = (
	status: number | undefined,
	text: string,
	settle = true,
	toolsRan = false,
	saved?: string | null,
) => {
	const message = {
		...makeAssistantReply(model, null, "", 0, 0),
		content: [],
		stopReason: "error" as const,
		errorMessage: text,
	}
	if (status !== undefined) {
		withProviderStatus(message, status)
	}
	if (settle) {
		settleProviderFailure(message)
	}
	return mapUnansweredToError("model_error", message, toolsRan, () => saved)
}

const CHOOSE =
	'If the provider does not offer "gpt-4.1" to this key, choose another model on the agent, and switch this session with POST /v1/sessions/{session_id}/runtime.'
const SHORTEN =
	"Send a shorter message. If a short one does not fit either, the agent's instructions and tools are too large for this model: switch this session to a model with a larger context window with POST /v1/sessions/{session_id}/runtime, or shorten them or choose a larger model on the agent, and start a new session."
const WAIT = "Wait a while, then try again."
const TOOLS_RAN =
	"What this turn's tools did is not undone, but the model no longer sees this turn: say in the next message what is already done."

describe("the error of a turn whose model request failed", () => {
	it.each([
		[404, "The model `gpt-4.1` does not exist or you do not have access to it."],
		[400, "gpt-4.1 is not a valid model ID"],
	])("names the next step for a model the provider does not have (%i)", (status, text) => {
		const { error_type, message } = failure(status, text)
		expect(error_type).toBe("model_request_failed_error")
		expect(message).toBe(
			`OpenAI returned ${status}: ${text}${text.endsWith(".") ? "" : "."} ${CHOOSE}`,
		)
	})

	it("is prompt_too_long when the conversation does not fit", () => {
		expect(failure(400, "Your input exceeds the context window of this model.", false)).toEqual({
			_tag: "TurnFailed",
			error_type: "prompt_too_long",
			message: `OpenAI returned 400: Your input exceeds the context window of this model. ${SHORTEN}`,
			terminal: false,
		})
	})

	it("asks for less work when the conversation stopped fitting after tools ran", () => {
		expect(
			failure(400, "Your input exceeds the context window of this model.", false, true),
		).toMatchObject({
			error_type: "prompt_too_long",
			message: `OpenAI returned 400: Your input exceeds the context window of this model. Ask for a smaller part of the work, so that its tool results fit, or switch this session to a model with a larger context window with POST /v1/sessions/{session_id}/runtime. ${TOOLS_RAN}`,
		})
	})

	it("stays a rate limit when the provider counts too many tokens a minute", () => {
		expect(failure(429, "Too many tokens, please wait.", false)).toMatchObject({
			error_type: "model_rate_limited_error",
			message: `OpenAI returned 429: Too many tokens, please wait. ${WAIT}`,
		})
	})

	it("says to try again after an answer that broke off", () => {
		expect(failure(undefined, "terminated")).toMatchObject({
			error_type: "model_request_failed_error",
			message: "OpenAI's answer broke off before it was complete: terminated. Try again.",
		})
	})

	it("does not ask for the message again when the turn's tools already did something", () => {
		expect(failure(undefined, "terminated", true, true).message).toBe(
			`OpenAI's answer broke off before it was complete: terminated. ${TOOLS_RAN}`,
		)
		expect(failure(503, "Service unavailable", true, true).message).toBe(
			`OpenAI returned 503: Service unavailable. ${TOOLS_RAN}`,
		)
	})

	it.each([
		[429, "Rate limit reached", "OpenAI returned 429: Rate limit reached"],
		[503, "The server is overloaded", "OpenAI returned 503: The server is overloaded"],
		[undefined, "Overloaded", "OpenAI request failed: Overloaded"],
		[undefined, "Connection error.", "The connection to OpenAI failed"],
		[
			undefined,
			"Connection error.: connect ECONNREFUSED 127.0.0.1:9",
			"The connection to OpenAI failed: connect ECONNREFUSED 127.0.0.1:9",
		],
	])("says to wait when the provider may answer later (%s %s)", (status, text, sentence) => {
		expect(failure(status, text).message).toBe(`${sentence}. ${WAIT}`)
		expect(failure(status, text, true, true).message).toBe(`${sentence}. ${TOOLS_RAN}`)
	})

	it("names a cut connection's cause after an answer that broke off", () => {
		expect(failure(undefined, "terminated: other side closed (UND_ERR_SOCKET)").message).toBe(
			"OpenAI's answer broke off before it was complete: terminated: other side closed (UND_ERR_SOCKET). Try again.",
		)
	})

	it.each([
		[
			"<!DOCTYPE html><html><head><title>502 Bad\n Gateway</title></head></html>",
			' titled "502 Bad Gateway"',
		],
		["502 <html><body>Bad Gateway</body></html>", ""],
	])("names an HTML page instead of quoting it (%s)", (page, titled) => {
		expect(failure(502, page).message).toBe(
			`OpenAI returned 502: an HTML page${titled} instead of an error message. ${WAIT}`,
		)
	})

	it.each([
		[403, "model_authentication_error"],
		[404, "model_request_failed_error"],
		[500, "model_request_failed_error"],
	])("does not read a billing problem into the links of an HTML page (%i)", (status, type) => {
		const page =
			'<!DOCTYPE html><html><head><title>Access denied</title></head><body><a href="/billing">Billing</a> <a>Credits</a></body></html>'
		const { error_type, message } = failure(status, page, true, false, null)
		expect(error_type).toBe(type)
		expect(message).toContain('an HTML page titled "Access denied"')
		expect(message).not.toContain("credit")
	})

	it.each([
		[
			"pcred_mine",
			"The request used the saved provider credential pcred_mine: its account at the provider needs credit or a higher limit. Then try again.",
		],
		[
			null,
			"The request used the deployment's own key for this provider: the deployment's operator has to add credit or raise the limit of its account at the provider. Then try again.",
		],
	])("says whose account a provider wants paid (%s)", (saved, step) => {
		expect(failure(402, "Payment required.", true, false, saved).message).toBe(
			`OpenAI returned 402: Payment required. ${step}`,
		)
		expect(failure(402, "Payment required.", true, true, saved).message).toBe(
			`OpenAI returned 402: Payment required. ${step.replace(" Then try again.", "")} ${TOOLS_RAN}`,
		)
	})

	it.each([
		[
			"pcred_mine",
			'The request used the saved provider credential pcred_mine. Check at the provider what its key may do; if the key is not valid, replace it on the Models page of the Dashboard, with "checkfu provider-credentials update" or with POST /v1/provider_credentials/pcred_mine.',
		],
		[
			null,
			"The request used the deployment's own key or settings for this provider. The deployment's operator has to check at the provider what that key may do, and replace it if it is not valid.",
		],
	])("does not call a key invalid that a provider only forbids something (%s)", (saved, step) => {
		expect(failure(403, "Country not supported", true, false, saved).message).toBe(
			`OpenAI returned 403: Country not supported. ${step}`,
		)
	})

	it("adds nothing where no step is known", () => {
		expect(failure(400, "Invalid request: unknown parameter").message).toBe(
			"OpenAI returned 400: Invalid request: unknown parameter",
		)
	})

	it("says that the model does not see the work of a turn that broke off after a tool ran", async () => {
		const contexts: Array<string> = []
		const models = makeScriptedPiModels(async (from, context) => {
			contexts.push(JSON.stringify(context.messages))
			const reply = makeAssistantReply(from, null, "Done.", 1, 1)
			if (contexts.length === 1) {
				return {
					...reply,
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: "tc_1", name: "file_ticket", arguments: {} }],
				}
			}
			return contexts.length === 2
				? { ...reply, content: [], stopReason: "error", errorMessage: "terminated" }
				: reply
		})
		const registry = createCheckfuRegistry()
		registry.install(
			defineExtension({
				name: "test.ticket",
				tools: [
					defineTool({
						name: "file_ticket",
						description: "File a ticket",
						parameters: { type: "object", properties: {} },
						callers: ["model"],
						replay: "safe",
						execute: async () => ({ output: [{ type: "text", text: "filed ticket 7" }] }),
					}),
				],
			}),
		)
		const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
			model: (provider, modelId) => models.getModel(provider, modelId),
		})
		const turn = (number: number, text: string, unpublishedOperationIds: ReadonlyArray<string>) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: `op:${number}`,
					unpublishedOperationIds,
					turn: number,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text,
				}),
			)
		try {
			expect(await turn(1, "File it.", [])).toMatchObject({
				ok: false,
				error: {
					error_type: "model_request_failed_error",
					message: `OpenAI's answer broke off before it was complete: terminated. ${TOOLS_RAN}`,
				},
			})
			expect(contexts[1]).toContain("filed ticket 7")
			expect(await turn(2, "Go on.", ["op:1"])).toMatchObject({ ok: true })
			expect(contexts).toHaveLength(3)
			expect(contexts[2]).toContain("Go on.")
			expect(contexts[2]).not.toContain("File it.")
			expect(contexts[2]).not.toContain("filed ticket 7")
		} finally {
			await backend.close()
		}
	})
})
