import { truncateText } from "@checkfu/domain/Session/TextBounds"
import {
	CUSTOM_HARNESS_VERSION,
	CustomHarnessRequest,
	CustomHarnessResponse,
	MAX_CUSTOM_HARNESS_REQUEST_BYTES,
	MAX_CUSTOM_HARNESS_RESPONSE_BYTES,
	MAX_CUSTOM_HARNESS_TOOL_CALLS,
	MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH,
} from "@checkfu/sdk/CustomHarness"
import type { CustomHarnessToolResult } from "@checkfu/sdk/CustomHarness"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { answerOf } from "../OpenApi/OpenApiCall.ts"
import type { WorkspaceToolResult } from "../Workspace/WorkspaceTools.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import { openSteppedHarness } from "./SteppedHarness.ts"
import type { SteppedHarnessContext, StepOutcome, StepRequest, ToolCall } from "./SteppedHarness.ts"

export const CUSTOM_HARNESS_STEP_TIMEOUT_MS = 60_000
interface StepHttpEndpoint {
	readonly endpoint: string
	readonly token: string
	readonly send?: typeof fetch
}

const stringifyRequest = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequest))
const parseResponse = Schema.decodeUnknownOption(Schema.fromJsonString(CustomHarnessResponse), {
	onExcessProperty: "error",
})
const encoder = new TextEncoder()

const invalidResponse = failedHarnessTurn(
	"custom_harness_response_invalid",
	"The custom harness response did not match the turn protocol.",
)
const unavailable = failedHarnessTurn(
	"custom_harness_unavailable",
	"The custom harness request could not be completed.",
)
const requestBody = (request: StepRequest) =>
	stringifyRequest({ ...request, version: CUSTOM_HARNESS_VERSION })

const outcomeOf = (response: CustomHarnessResponse): StepOutcome => {
	switch (response.type) {
		case "tool_call":
			return {
				type: response.type,
				id: response.id,
				name: response.name,
				arguments: response.arguments,
			}
		case "error":
			return failedHarnessTurn(
				"custom_harness_turn_failed",
				"The custom harness could not complete the turn.",
			)
		case "reply":
			return {
				ok: true,
				reply: {
					thinking: null,
					text: response.text,
					input_tokens: 0,
					output_tokens: 0,
					...response.usage,
					stop_reason: { type: "end_turn" },
				},
			}
	}
}

const postStep = async (
	options: StepHttpEndpoint,
	body: string,
	signal: AbortSignal,
): Promise<StepOutcome> => {
	const timeout = new AbortController()
	const deadline = setTimeout(() => timeout.abort(), CUSTOM_HARNESS_STEP_TIMEOUT_MS)
	const stepSignal = AbortSignal.any([signal, timeout.signal])
	try {
		stepSignal.throwIfAborted()
		const send = options.send ?? fetch
		const response = await send(options.endpoint, {
			method: "POST",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${options.token}`,
				"content-type": "application/json",
			},
			body,
			redirect: "manual",
			signal: stepSignal,
		})
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined)
			return unavailable
		}
		const answer = await answerOf(response, "POST", stepSignal, MAX_CUSTOM_HARNESS_RESPONSE_BYTES)
		const decoded = answer.ok ? Option.getOrUndefined(parseResponse(answer.body)) : undefined
		return decoded === undefined ? invalidResponse : outcomeOf(decoded)
	} catch {
		if (signal.aborted) {
			return interruptedTurn
		}
		return timeout.signal.aborted
			? failedHarnessTurn("custom_harness_timeout", "The custom harness step timed out.")
			: unavailable
	} finally {
		clearTimeout(deadline)
	}
}

const toolResult = (
	call: ToolCall,
	result: WorkspaceToolResult,
	truncated?: true,
): CustomHarnessToolResult => {
	const parts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
	const fullText = parts.join("\n")
	const text = truncateText(fullText, MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH)
	return {
		id: call.id,
		name: call.name,
		arguments: call.arguments,
		text,
		is_error: result.isError,
		...(!truncated && text === fullText && parts.length === result.content.length
			? {}
			: { truncated: true }),
	}
}

export const openCustomHarness = (options: SteppedHarnessContext & StepHttpEndpoint) =>
	openSteppedHarness(options, {
		kind: "custom",
		maximumCalls: MAX_CUSTOM_HARNESS_TOOL_CALLS,
		fits: (request) =>
			encoder.encode(requestBody(request)).byteLength <= MAX_CUSTOM_HARNESS_REQUEST_BYTES,
		exchange: (request, _turn, signal) => postStep(options, requestBody(request), signal),
		toolResult,
	})
