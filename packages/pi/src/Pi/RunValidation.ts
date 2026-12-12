import type { AssistantMessage } from "@earendil-works/pi-ai"

export type ModelStopValidationResult =
	| { readonly ok: true }
	| {
			readonly ok: false
			readonly reason: "empty_stop" | "truncated_tool_call"
			readonly message: string
	  }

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

export type StreamDeltaKind = "text" | "thinking" | "tool_arguments"

export interface StreamLoopDetectorOptions {
	readonly windowChars?: number
	readonly repeatThreshold?: number
	readonly minPatternChars?: number
}

export interface StreamLoopCheckResult {
	readonly looped: boolean
	readonly sample?: string
}

export interface StreamLoopDetector {
	readonly push: (kind: StreamDeltaKind, delta: string) => StreamLoopCheckResult
	readonly reset: () => void
}

const DEFAULT_WINDOW_CHARS = 2000
const DEFAULT_REPEAT_THRESHOLD = 4
const DEFAULT_MIN_PATTERN_CHARS = 16
const SMALL_DELTA_THRESHOLD = 64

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
			if (checked.has(gram) || gram.trim().length < minNonWhitespace) {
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
		if (gram.trim().length < minNonWhitespace) {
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
