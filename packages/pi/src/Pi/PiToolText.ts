import { utf8ByteLength } from "@earendil-works/chord/output"
import type { ToolExecutionResult } from "@earendil-works/pi-durable"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/** Maximum UTF-8 bytes and line count allowed in model-facing tool text output. */
export const MODEL_TEXT_LIMITS = { maxBytes: 50 * 1024, maxLines: 2000 } as const

const NOTE_BYTES = 512

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** Returns true when a string parses as a non-null JSON object or array. */
export const looksLikeJson = (text: string): boolean => {
	const value = Option.getOrNull(decodeJson(text))
	return typeof value === "object" && value !== null
}

const lineCount = (text: string): number => {
	let lines = 1
	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
		lines += 1
	}
	return lines
}

const headWithin = (text: string, maxBytes: number): string => {
	let bytes = 0
	let end = 0
	for (const char of text) {
		const size = utf8ByteLength(char)
		if (bytes + size > maxBytes) {
			break
		}
		bytes += size
		end += char.length
	}
	return text.slice(0, end)
}

const jsonNote = (
	what: string,
	size: number,
	unit: "bytes" | "lines",
	saved: string | undefined,
): string => {
	const limit = unit === "bytes" ? MODEL_TEXT_LIMITS.maxBytes : MODEL_TEXT_LIMITS.maxLines
	const next =
		saved === undefined
			? "Narrow the request: filter, paginate or ask for fewer fields."
			: `The whole result is saved at ${saved}; read it with read or jq.`
	return `[${what} is ${size} ${unit} of JSON, more than the ${limit} ${unit} a tool result can show, so it is left out rather than cut. ${next}]`
}

/** Checks whether `text` stays within both the byte and line caps of `MODEL_TEXT_LIMITS`. */
export const fitsModelText = (text: string): boolean =>
	utf8ByteLength(text) <= MODEL_TEXT_LIMITS.maxBytes &&
	lineCount(text) <= MODEL_TEXT_LIMITS.maxLines

/** Truncates plain text or replaces oversized JSON with a pointer note so it fits `MODEL_TEXT_LIMITS`. */
const boundModelText = (text: string, what: string, saved?: string): string => {
	const bytes = utf8ByteLength(text)
	const lines = lineCount(text)
	if (bytes <= MODEL_TEXT_LIMITS.maxBytes && lines <= MODEL_TEXT_LIMITS.maxLines) {
		return text
	}
	if (looksLikeJson(text)) {
		return bytes > MODEL_TEXT_LIMITS.maxBytes
			? jsonNote(what, bytes, "bytes", saved)
			: jsonNote(what, lines, "lines", saved)
	}
	const room = MODEL_TEXT_LIMITS.maxBytes - NOTE_BYTES
	const kept: Array<string> = []
	let used = 0
	for (const line of text.split("\n").slice(0, MODEL_TEXT_LIMITS.maxLines - 1)) {
		const size = utf8ByteLength(line) + 1
		if (used + size > room) {
			// Whole lines end the text once they fill half of it; before that the line is cut instead.
			if (used < room / 2) {
				kept.push(headWithin(line, room - used))
			}
			break
		}
		kept.push(line)
		used += size
	}
	const head = kept.join("\n")
	const more = bytes - utf8ByteLength(head)
	return saved === undefined
		? `${head}\n[truncated: ${more} bytes more; narrow the request]`
		: `${head}\n[truncated: ${more} bytes more; the whole result is saved at ${saved}]`
}

type Output = NonNullable<ToolExecutionResult["output"]>

/** Applies `boundModelText` to the text blocks of a tool output array while preserving images and prefaces. */
export const boundModelOutput = (
	output: Output,
	what: string,
	{ preface = [], saved }: { readonly preface?: Output; readonly saved?: string } = {},
): Output => {
	const texts = output.flatMap((item) => (item.type === "text" ? [item.text] : []))
	const joined = texts.join("\n")
	if (texts.length === 0 || fitsModelText(joined)) {
		return [...preface, ...output]
	}
	const bounded = boundModelText(joined, what, saved)
	let placed = false
	const result: Output = [...preface]
	for (const item of output) {
		if (item.type !== "text") {
			result.push(item)
		} else if (!placed) {
			placed = true
			result.push({ type: "text", text: bounded })
		}
	}
	return result
}
