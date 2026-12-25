import { describe, expect, it } from "vitest"
import { mapUnansweredToError } from "../src/Pi/PiRefusals.ts"
import { settleProviderFailure, withProviderStatus } from "../src/Providers/ProviderFailures.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const model = makeScriptedPiModels(() => Promise.reject(new Error("unused"))).getModel(
	"openai",
	"gpt-4.1",
)
if (model === undefined) {
	throw new Error("Expected openai/gpt-4.1 in the test catalog.")
}

const failure = (status: number | undefined, text: string, settle = true) => {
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
	return mapUnansweredToError("model_error", message)
}

const CHOOSE =
	'If the provider does not offer "gpt-4.1" to this key, choose another model on the agent, and switch this session with POST /v1/sessions/{session_id}/runtime.'
const SHORTEN =
	"Send a shorter message, start a new session, or give this one a model with a larger context window with POST /v1/sessions/{session_id}/runtime."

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

	it("stays a rate limit when the provider counts too many tokens a minute", () => {
		expect(failure(429, "Too many tokens, please wait.", false)).toMatchObject({
			error_type: "model_rate_limited_error",
			message: "OpenAI returned 429: Too many tokens, please wait.",
		})
	})

	it("says to send the message again after an answer that broke off", () => {
		expect(failure(undefined, "terminated")).toMatchObject({
			error_type: "model_request_failed_error",
			message:
				"OpenAI's answer broke off before it was complete: terminated. Send the message again.",
		})
	})

	it("adds nothing where no step is known", () => {
		expect(failure(400, "Invalid request: unknown parameter").message).toBe(
			"OpenAI returned 400: Invalid request: unknown parameter",
		)
	})
})
