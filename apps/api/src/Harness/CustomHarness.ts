import { truncateText } from "@checkfu/domain/Session/TextBounds"
import {
	CUSTOM_HARNESS_STREAM_TYPE,
	CUSTOM_HARNESS_VERSION,
	CustomHarnessRequest,
	CustomHarnessResponse,
	CustomHarnessStreamFrame,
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
import type { RuntimeResponsePreview, StartRuntimePreview } from "./TurnPreviews.ts"

export const CUSTOM_HARNESS_STEP_TIMEOUT_MS = 60_000
interface StepHttpEndpoint {
	readonly endpoint: string
	readonly token: string
	readonly send?: typeof fetch
	readonly startPreview?: StartRuntimePreview
}

const stringifyRequest = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequest))
const parseResponse = Schema.decodeUnknownOption(Schema.fromJsonString(CustomHarnessResponse), {
	onExcessProperty: "error",
})
const parseFrame = Schema.decodeUnknownOption(Schema.fromJsonString(CustomHarnessStreamFrame), {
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

const outcomeOf = (response: CustomHarnessResponse, startedAt?: number): StepOutcome => {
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
					...(startedAt === undefined ? {} : { response_started_at: startedAt }),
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

const readStream = async (
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	preview: RuntimeResponsePreview | undefined,
): Promise<StepOutcome> => {
	const reader = body.getReader()
	const decoder = new TextDecoder("utf-8", { fatal: true })
	const cancel = () => void reader.cancel().catch(() => undefined)
	signal.addEventListener("abort", cancel, { once: true })
	let pending: Array<string> = []
	let bytes = 0
	let result: CustomHarnessResponse | undefined
	let ended = false
	const consume = (line: string) => {
		if (line.trim() === "") {
			return true
		}
		const frame = Option.getOrUndefined(parseFrame(line))
		if (frame === undefined || result !== undefined) {
			return false
		}
		switch (frame.type) {
			case "text_delta":
				preview?.text(0, frame.text)
				break
			case "thinking_start":
				preview?.thinking()
				break
			default:
				result = frame
		}
		return true
	}
	const decode = (input?: Uint8Array) => {
		try {
			return decoder.decode(input, { stream: input !== undefined })
		} catch {
			return undefined
		}
	}
	const consumeChunk = (text: string) => {
		let start = 0
		for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
			pending.push(text.slice(start, end))
			if (!consume(pending.join(""))) {
				return false
			}
			pending = []
			start = end + 1
		}
		if (start < text.length) {
			pending.push(text.slice(start))
		}
		return true
	}
	try {
		for (;;) {
			signal.throwIfAborted()
			const chunk = await reader.read()
			signal.throwIfAborted()
			if (chunk.done) {
				ended = true
				const tail = decode()
				if (
					tail === undefined ||
					!consumeChunk(tail) ||
					!consume(pending.join("")) ||
					result === undefined
				) {
					return invalidResponse
				}
				return outcomeOf(
					result,
					result.type === "reply" && preview?.matches(result.text) === true
						? preview.startedAt
						: undefined,
				)
			}
			bytes += chunk.value.byteLength
			if (bytes > MAX_CUSTOM_HARNESS_RESPONSE_BYTES) {
				return invalidResponse
			}
			const text = decode(chunk.value)
			if (text === undefined || !consumeChunk(text)) {
				return invalidResponse
			}
		}
	} finally {
		signal.removeEventListener("abort", cancel)
		if (!ended) {
			cancel()
		}
		reader.releaseLock()
	}
}

const postStep = async (
	options: StepHttpEndpoint,
	request: StepRequest,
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
				accept: `${CUSTOM_HARNESS_STREAM_TYPE}, application/json`,
				authorization: `Bearer ${options.token}`,
				"content-type": "application/json",
			},
			body: requestBody(request),
			redirect: "manual",
			signal: stepSignal,
		})
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined)
			return unavailable
		}
		if (
			response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
			CUSTOM_HARNESS_STREAM_TYPE
		) {
			return response.body === null
				? invalidResponse
				: await readStream(response.body, stepSignal, options.startPreview?.(request.operation_id))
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
		exchange: (request, _turn, signal) => postStep(options, request, signal),
		toolResult,
	})
