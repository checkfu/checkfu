import type { Context } from "@earendil-works/chord/context"
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	StreamOptions,
} from "@earendil-works/pi-ai"
import type { Models } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { contentText } from "@earendil-works/pi-ai/utils/text"
import {
	AssistantEntry,
	GenerationTask,
	ToolResultEntry,
	UserEntry,
	defineExtension,
	hook,
} from "@earendil-works/pi-durable"
import type { Cursor, EntryRecord, Extension, HookApi } from "@earendil-works/pi-durable"
import { MAX_TOOL_CALLS_PER_TURN } from "../Protocol/Limits.ts"
import { withProviderFailure } from "../Providers/ProviderFailures.ts"
import type { ProviderFailure, ProviderFailureType } from "../Providers/ProviderFailures.ts"
import { isRefusalAssistantMessage } from "../Providers/Refusals.ts"

/** Error message attached when a model stream is aborted for repeating output across cycles. */
export const STREAM_LOOP_ABORT_MESSAGE =
	"Model stream was aborted after repeating itself across multiple cycles."

/** Error message attached when a model stream sends nothing for longer than the turn's idle timeout. */
export const STREAM_IDLE_ABORT_MESSAGE =
	"Model stream was aborted after sending nothing for longer than the agent's stream idle timeout."

/** Error type recorded when a model stream sends nothing for longer than the turn's idle timeout. */
export const MODEL_STREAM_IDLE = "model_stream_idle" satisfies ProviderFailureType

/** Synthetic user continuation prompt emitted after an empty output-length stop. */
export const LENGTH_CONTINUATION_PROMPT = "Continue from where you stopped and provide your answer."

/** Sent when a reply reached the output limit inside a tool call, which therefore did not run. */
export const CUT_OFF_CALL_PROMPT =
	"Your last reply reached the output limit partway through a tool call, so the call did not run. Do the work in smaller steps: for a long file, write the first part and then add the rest with further calls."

/** Maximum number of automatic continuation prompts in a row after replies cut off at the output limit. */
const MAX_LENGTH_CONTINUATIONS = 2

/** Result of validating a model's stop state and tool calls before accepting an assistant message. */
export type ModelStopValidationResult =
	| { readonly ok: true }
	| {
			readonly ok: false
			readonly reason: "empty_stop" | "truncated_tool_call"
			readonly message: string
	  }

/** Rejects empty non-length stops and truncated, unexecuted, or malformed tool calls on an assistant message. */
export const validateModelStop = (message: AssistantMessage): ModelStopValidationResult => {
	let hasText = false
	let hasThinking = false
	let toolCallCount = 0

	for (const block of message.content) {
		if (block.type === "text") {
			if (block.text.trim().length > 0) {
				hasText = true
			}
			continue
		}
		if (block.type === "thinking") {
			if (block.thinking.trim().length > 0 || block.redacted === true) {
				hasThinking = true
			}
			continue
		}
		toolCallCount += 1
		if (message.stopReason === "length") {
			return {
				ok: false,
				reason: "truncated_tool_call",
				message: "Model hit length limit while emitting a tool call.",
			}
		}
		if (message.stopReason !== "toolUse") {
			return {
				ok: false,
				reason: "truncated_tool_call",
				message: `Model stopped (${message.stopReason}) with an unexecuted tool call for "${block.name}".`,
			}
		}
		if (block.name.trim().length === 0) {
			return {
				ok: false,
				reason: "truncated_tool_call",
				message: "Model emitted a tool call with an empty tool name.",
			}
		}
		if (block.id.trim().length === 0) {
			return {
				ok: false,
				reason: "truncated_tool_call",
				message: `Model emitted a tool call for "${block.name}" with an empty id.`,
			}
		}
		if (block.argumentsError !== undefined && block.argumentsError.length > 0) {
			return {
				ok: false,
				reason: "truncated_tool_call",
				message: `Model emitted malformed arguments for "${block.name}": ${block.argumentsError}`,
			}
		}
	}

	if (!hasText && !hasThinking && toolCallCount === 0) {
		if (message.stopReason === "length") {
			return { ok: true }
		}
		return {
			ok: false,
			reason: "empty_stop",
			message: `Model stopped (${message.stopReason}) with no text, thinking, or tool calls.`,
		}
	}

	return { ok: true }
}

/** Kind of streaming delta fed into a `StreamLoopDetector`. */
type StreamDeltaKind = "text" | "thinking" | "tool_arguments"

/** Sliding window, repeat threshold, and pattern length parameters for stream loop detection. */
export interface StreamLoopDetectorOptions {
	readonly windowChars?: number
	readonly repeatThreshold?: number
	readonly minPatternChars?: number
}

/** Result from pushing a delta into `StreamLoopDetector`, including the repeated sample when tripped. */
interface StreamLoopCheckResult {
	readonly looped: boolean
	readonly sample?: string
}

/** Stateful detector identifying repetitive degeneration loops in streamed text and thinking deltas. */
export interface StreamLoopDetector {
	readonly push: (kind: StreamDeltaKind, delta: string) => StreamLoopCheckResult
	readonly reset: () => void
}

const DEFAULT_WINDOW_CHARS = 2000
const DEFAULT_REPEAT_THRESHOLD = 4
const DEFAULT_MIN_PATTERN_CHARS = 16
const SMALL_DELTA_THRESHOLD = 64
const MIN_DISTINCT_PATTERN_CHARS = 3

/** Defaults for live model streams: requires a multi-character phrase repeating for many cycles. */
export const LIVE_STREAM_LOOP_OPTIONS: StreamLoopDetectorOptions = {
	windowChars: 4096,
	repeatThreshold: 8,
	minPatternChars: 24,
}

// A window cut by UTF-16 code units can split a surrogate pair at either end; the halves are not characters.
const isLoneSurrogate = (ch: string): boolean => {
	const code = ch.charCodeAt(0)
	return ch.length === 1 && code >= 0xd8_00 && code <= 0xdf_ff
}

const hasSufficientPatternDiversity = (gram: string): boolean => {
	const distinct = new Set<string>()
	for (const ch of gram) {
		if (ch.trim().length === 0 || isLoneSurrogate(ch)) {
			continue
		}
		distinct.add(ch)
		if (distinct.size >= MIN_DISTINCT_PATTERN_CHARS) {
			return true
		}
	}
	return false
}

const countNonOverlapping = (haystack: string, needle: string, limit: number): number => {
	let count = 0
	let pos = 0
	while (count < limit) {
		const idx = haystack.indexOf(needle, pos)
		if (idx === -1) {
			break
		}
		count += 1
		pos = idx + needle.length
	}
	return count
}

const detectLoopInBuffer = (
	buffer: string,
	deltaLength: number,
	ngramLen: number,
	repeatThreshold: number,
): StreamLoopCheckResult => {
	if (buffer.length < ngramLen * repeatThreshold) {
		return { looped: false }
	}
	const minNonWhitespace = Math.min(4, ngramLen)
	if (deltaLength <= SMALL_DELTA_THRESHOLD) {
		const start = Math.max(0, buffer.length - deltaLength - ngramLen + 1)
		const checked = new Set<string>()
		for (let i = buffer.length - ngramLen; i >= start; i--) {
			const gram = buffer.slice(i, i + ngramLen)
			if (
				checked.has(gram) ||
				gram.trim().length < minNonWhitespace ||
				!hasSufficientPatternDiversity(gram)
			) {
				continue
			}
			checked.add(gram)
			if (countNonOverlapping(buffer, gram, repeatThreshold) >= repeatThreshold) {
				return { looped: true, sample: gram }
			}
		}
		return { looped: false }
	}

	const seen = new Map<string, { count: number; nextAllowed: number }>()
	for (let i = 0; i <= buffer.length - ngramLen; i++) {
		const gram = buffer.slice(i, i + ngramLen)
		if (gram.trim().length < minNonWhitespace || !hasSufficientPatternDiversity(gram)) {
			continue
		}
		const entry = seen.get(gram)
		if (entry === undefined) {
			seen.set(gram, { count: 1, nextAllowed: i + ngramLen })
		} else if (i >= entry.nextAllowed) {
			entry.count += 1
			entry.nextAllowed = i + ngramLen
			if (entry.count >= repeatThreshold) {
				return { looped: true, sample: gram }
			}
		}
	}
	return { looped: false }
}

/** Creates a sliding-window `StreamLoopDetector` that monitors text and thinking streams while exempting tool arguments. */
export const createStreamLoopDetector = (
	options?: StreamLoopDetectorOptions,
): StreamLoopDetector => {
	const windowChars = Math.max(32, Math.trunc(options?.windowChars ?? DEFAULT_WINDOW_CHARS))
	const repeatThreshold = Math.max(
		2,
		Math.trunc(options?.repeatThreshold ?? DEFAULT_REPEAT_THRESHOLD),
	)
	const ngramLen = Math.max(
		4,
		Math.trunc(
			options?.minPatternChars ??
				Math.min(
					DEFAULT_MIN_PATTERN_CHARS,
					Math.max(8, Math.floor(windowChars / (repeatThreshold * 2))),
				),
		),
	)

	let textBuffer = ""
	let thinkingBuffer = ""

	return {
		push: (kind, delta) => {
			if (kind === "tool_arguments" || delta.length === 0) {
				return { looped: false }
			}
			const next = (kind === "text" ? textBuffer : thinkingBuffer) + delta
			const trimmed = next.length > windowChars ? next.slice(next.length - windowChars) : next
			if (kind === "text") {
				textBuffer = trimmed
			} else {
				thinkingBuffer = trimmed
			}
			return detectLoopInBuffer(trimmed, delta.length, ngramLen, repeatThreshold)
		},
		reset: () => {
			textBuffer = ""
			thinkingBuffer = ""
		},
	}
}

const abortedMessage = (
	model: Model<Api>,
	partial: AssistantMessage | undefined,
	failure: Omit<ProviderFailure, "retryable">,
): AssistantMessage => {
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: partial?.api ?? model.api,
		provider: partial?.provider ?? model.provider,
		model: partial?.model ?? model.id,
		usage: partial?.usage ?? {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		timestamp: partial?.timestamp ?? Date.now(),
	}
	withProviderFailure(message, { ...failure, retryable: false })
	return message
}

const loops = new WeakSet<AssistantMessage>()

/** Only aborts from this process's detector can trigger a retry. */
export const isLoopAbort = (message: AssistantMessage): boolean => loops.has(message)

const loopAbortedMessage = (model: Model<Api>, partial: AssistantMessage | undefined) => {
	const message = abortedMessage(model, partial, {
		error_type: "model_request_failed_error",
		message: STREAM_LOOP_ABORT_MESSAGE,
	})
	loops.add(message)
	return message
}

const guardStream = (
	model: Model<Api>,
	parentSignal: AbortSignal | undefined,
	detectorOptions: StreamLoopDetectorOptions,
	idleTimeoutMs: number | undefined,
	start: (signal: AbortSignal) => AssistantMessageEventStream,
): AssistantMessageEventStream => {
	const output = createAssistantMessageEventStream()
	const controller = new AbortController()
	let idleTimer: ReturnType<typeof setTimeout> | undefined
	let idled = false
	const armIdleTimer = () => {
		if (idleTimeoutMs === undefined) {
			return
		}
		clearTimeout(idleTimer)
		idleTimer = setTimeout(() => {
			idled = true
			controller.abort()
			output.push({
				type: "error",
				reason: "error",
				error: abortedMessage(model, undefined, {
					error_type: MODEL_STREAM_IDLE,
					message: STREAM_IDLE_ABORT_MESSAGE,
				}),
			})
			output.end()
		}, idleTimeoutMs)
	}
	const onParentAbort = () => {
		controller.abort(parentSignal?.reason)
	}
	if (parentSignal?.aborted === true) {
		controller.abort(parentSignal.reason)
	} else {
		parentSignal?.addEventListener("abort", onParentAbort, { once: true })
	}

	const detector = createStreamLoopDetector(detectorOptions)

	void (async () => {
		try {
			armIdleTimer()
			const source = start(controller.signal)
			let opening: AssistantMessageEvent | undefined
			for await (const event of source) {
				if (idled) {
					return
				}
				armIdleTimer()
				if (event.type === "text_delta" || event.type === "thinking_delta") {
					const kind = event.type === "text_delta" ? "text" : "thinking"
					if (detector.push(kind, event.delta).looped) {
						controller.abort()
						output.push({
							type: "error",
							reason: "error",
							error: loopAbortedMessage(model, event.partial),
						})
						output.end()
						return
					}
				}
				// A rejected first delta must not open an empty preview before a retry.
				if (opening !== undefined) {
					output.push(opening)
					opening = undefined
				}
				if (event.type === "text_start" || event.type === "thinking_start") {
					opening = event
					continue
				}
				output.push(event)
			}
			output.end()
		} catch (error) {
			if (idled) {
				return
			}
			const failed: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: controller.signal.aborted ? "aborted" : "error",
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			}
			output.push({
				type: "error",
				reason: controller.signal.aborted ? "aborted" : "error",
				error: failed,
			})
			output.end()
		} finally {
			clearTimeout(idleTimer)
			parentSignal?.removeEventListener("abort", onParentAbort)
		}
	})()

	return output
}

const withStreamSignal = <Options extends StreamOptions | undefined>(
	options: Options,
	signal: AbortSignal,
): Options & { readonly signal: AbortSignal } => ({ ...options, signal })

/**
 * Wraps `models` so live `stream` and `streamSimple` calls abort repetitive text or
 * thinking degeneration loops while explicitly exempting `toolcall_delta` streams.
 */
export const withStreamLoopGuard = <M extends Models>(
	models: M,
	detectorOptions: StreamLoopDetectorOptions = LIVE_STREAM_LOOP_OPTIONS,
	idleTimeoutMs: () => number | undefined = () => undefined,
): M => {
	const guarded: M = {
		...models,
		stream: (model, context, options) =>
			guardStream(model, options?.signal, detectorOptions, idleTimeoutMs(), (signal) =>
				models.stream(model, context, withStreamSignal(options, signal)),
			),
		streamSimple: (model, context, options) =>
			guardStream(model, options?.signal, detectorOptions, idleTimeoutMs(), (signal) =>
				models.streamSimple(model, context, withStreamSignal(options, signal)),
			),
		complete: (model, context, options) => guarded.stream(model, context, options).result(),
		completeSimple: (model, context, options) =>
			guarded.streamSimple(model, context, options).result(),
	}
	return guarded
}

const isLengthEmptyCandidate = (message: AssistantMessage): boolean => {
	if (message.stopReason !== "length") {
		return false
	}
	for (const block of message.content) {
		if (block.type === "toolCall") {
			return false
		}
		if (block.type === "text" && block.text.trim().length > 0) {
			return false
		}
	}
	return true
}

/** Whether a user message is a prompt the run sent itself after a reply cut off at the output limit. */
export const isContinuationPrompt = (text: string): boolean =>
	text === LENGTH_CONTINUATION_PROMPT || text === CUT_OFF_CALL_PROMPT

/** The text of a user message entry, empty for any other. */
export const userText = (entry: EntryRecord): string => {
	const message = entry.kind === UserEntry.kind ? entry.model?.[0] : undefined
	return message?.role === "user" ? contentText(message.content, "") : ""
}

const isCutOffInCall = (message: AssistantMessage): boolean =>
	message.stopReason === "length" && message.content.some((block) => block.type === "toolCall")

/** Whether the last replies were already continued as often in a row as allowed. */
const continuationsSpent = async (api: HookApi, context: Context): Promise<boolean> => {
	const page = await api.entries(
		{ order: "descending" },
		MAX_LENGTH_CONTINUATIONS * 2 + 2,
		undefined,
		context,
	)
	let continuations = 0
	for (const entry of page.items) {
		if (isContinuationPrompt(userText(entry))) {
			continuations += 1
		} else if (entry.kind !== AssistantEntry.kind) {
			break
		}
	}
	return continuations >= MAX_LENGTH_CONTINUATIONS
}

const precedingAnswer = async (api: HookApi, context: Context): Promise<string | undefined> => {
	const results = new Set<string>()
	let cursor: Cursor | undefined
	do {
		const page = await api.entries({ order: "descending" }, 8, cursor, context)
		for (const entry of page.items) {
			const message = entry.model?.[0]
			if (ToolResultEntry.is(entry) && message?.role === "toolResult" && !message.isError) {
				if (results.has(message.toolCallId) || results.size === MAX_TOOL_CALLS_PER_TURN) {
					return undefined
				}
				results.add(message.toolCallId)
				continue
			}
			if (
				!AssistantEntry.is(entry) ||
				message?.role !== "assistant" ||
				message.stopReason !== "toolUse" ||
				results.size === 0
			) {
				return undefined
			}
			const calls = message.content.filter((block) => block.type === "toolCall")
			if (calls.length !== results.size || !calls.every((call) => results.delete(call.id))) {
				return undefined
			}
			const text = contentText(message.content, "")
			return text.trim().length > 0 ? text : undefined
		}
		cursor = page.next
	} while (cursor !== undefined)
	return undefined
}

/**
 * Pi Durable extension enforcing run stop validation on live turns:
 * - Preserves text from a successful tool round when the next reply stops empty.
 * - Rejects other empty non-length stops and truncated/unexecuted/malformed tool calls before settling.
 * - Continues a reply the output limit (`stopReason === "length"`) left empty or cut off inside a tool call,
 *   up to `MAX_LENGTH_CONTINUATIONS` times in a row. The cut-off call is dropped from the history.
 */
export const runValidationExtension = (): Extension =>
	defineExtension({
		name: "checkfu-run-validation",
		hooks: [
			hook(GenerationTask, {
				async afterResponse(message, api, context) {
					if (
						message.stopReason === "error" ||
						message.stopReason === "aborted" ||
						isRefusalAssistantMessage(message)
					) {
						return
					}
					const validation = validateModelStop(message)
					if (
						validation.ok ||
						(isCutOffInCall(message) && !(await continuationsSpent(api, context)))
					) {
						return
					}
					if (validation.reason === "empty_stop" && message.stopReason === "stop") {
						const text = await precedingAnswer(api, context)
						if (text !== undefined) {
							message.content = [{ type: "text", text }]
							return
						}
					}
					message.stopReason = "error"
					withProviderFailure(message, {
						error_type: "model_request_failed_error",
						retryable: false,
						message: validation.message,
					})
					delete message.errorMessage
				},
				async onYield(answer, api, context) {
					if (isCutOffInCall(answer)) {
						answer.content = answer.content.filter((block) => block.type !== "toolCall")
						return { kind: "continue", continue: CUT_OFF_CALL_PROMPT }
					}
					if (
						isRefusalAssistantMessage(answer) ||
						!isLengthEmptyCandidate(answer) ||
						(await continuationsSpent(api, context))
					) {
						return undefined
					}
					return { kind: "continue", continue: LENGTH_CONTINUATION_PROMPT }
				},
			}),
		],
	})
