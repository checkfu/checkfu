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
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Ndjson from "effect/encoding/Ndjson"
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
const decodeFrame = Schema.decodeUnknownEffect(CustomHarnessStreamFrame, {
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
					...(response.truncated === true ? { truncated: true as const } : {}),
					input_tokens: 0,
					output_tokens: 0,
					...response.usage,
					stop_reason: { type: response.stop_reason ?? "end_turn" },
				},
			}
	}
}

const invalidBody = "invalid_body" as const
const readFailed = "read_failed" as const
type StepBody = Stream.Stream<Uint8Array, typeof invalidBody | typeof readFailed>

const readBody = (body: ReadableStream<Uint8Array>): StepBody =>
	Stream.fromReadableStream({
		evaluate: () => body,
		onError: () => readFailed,
		releaseLockOnEnd: true,
	}).pipe(
		Stream.mapAccumEffect(
			() => 0,
			(size, chunk) => {
				const total = size + chunk.byteLength
				return total > MAX_CUSTOM_HARNESS_RESPONSE_BYTES
					? Effect.fail(invalidBody)
					: Effect.succeed([total, [chunk]] as const)
			},
		),
	)

const streamedOutcome = (body: StepBody, preview: RuntimeResponsePreview | undefined) =>
	body.pipe(
		Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
		Stream.mapEffect((frame) => decodeFrame(frame)),
		Stream.runFoldEffect(
			(): CustomHarnessResponse | undefined => undefined,
			(terminal, frame) => {
				if (terminal !== undefined) {
					return Effect.fail(invalidBody)
				}
				switch (frame.type) {
					case "text_delta":
						preview?.text(0, frame.text)
						return Effect.undefined
					case "thinking_start":
						preview?.thinking()
						return Effect.undefined
					default:
						return Effect.succeed(frame)
				}
			},
		),
		Effect.map((terminal) =>
			terminal === undefined
				? invalidResponse
				: outcomeOf(
						terminal,
						terminal.type === "reply" && preview?.matches(terminal.text) === true
							? preview.startedAt
							: undefined,
					),
		),
	)

const jsonOutcome = (body: StepBody) =>
	Stream.runCollect(body).pipe(
		Effect.flatMap((chunks) =>
			Effect.try({
				try: () => {
					const decoder = new TextDecoder("utf-8", { fatal: true })
					const text = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("")
					const decoded = Option.getOrUndefined(parseResponse(text + decoder.decode()))
					return decoded === undefined ? invalidResponse : outcomeOf(decoded)
				},
				catch: () => invalidBody,
			}),
		),
	)

const readResponse = async (
	response: Response,
	signal: AbortSignal,
	startPreview: () => RuntimeResponsePreview | undefined,
): Promise<StepOutcome> => {
	const { body } = response
	if (body === null) {
		return invalidResponse
	}
	try {
		const streamed =
			response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
			CUSTOM_HARNESS_STREAM_TYPE
		const declared = Number(response.headers.get("content-length"))
		if (!streamed && Number.isFinite(declared) && declared > MAX_CUSTOM_HARNESS_RESPONSE_BYTES) {
			return invalidResponse
		}
		const source = readBody(body)
		const read = streamed ? streamedOutcome(source, startPreview()) : jsonOutcome(source)
		return await Effect.runPromise(
			read.pipe(
				Effect.catch((error) =>
					Effect.succeed(error === readFailed ? unavailable : invalidResponse),
				),
			),
			{ signal },
		)
	} finally {
		// Response cleanup must not hold up the turn if the remote body has stopped responding.
		void body.cancel().catch(() => undefined)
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
		return await readResponse(response, stepSignal, () =>
			options.startPreview?.(request.operation_id),
		)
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
