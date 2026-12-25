import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as YAML from "yaml"
import {
	escapeQuotedTerminalCodePoints,
	escapeTerminalControlCharacters,
	hasUnsafeTerminalCodePoint,
	stringifyTerminalSafeJson,
} from "./TerminalOutput.ts"

export const OUTPUT_FORMATS = ["auto", "json", "jsonl", "yaml", "pretty", "raw"] as const
type OutputFormat = (typeof OUTPUT_FORMATS)[number]

type NormalizedPrimitive = string | number | boolean | null | undefined
type NormalizedArray = ReadonlyArray<NormalizedValue>
interface NormalizedObject {
	readonly [key: string]: NormalizedValue
}
export type NormalizedValue = NormalizedPrimitive | NormalizedArray | NormalizedObject
type MutableNormalizedObject = Record<string, NormalizedValue>

const isNormalizedArray = (value: NormalizedValue): value is NormalizedArray => Array.isArray(value)

const isNormalizedObject = (value: NormalizedValue): value is NormalizedObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const setOwnProperty = (
	target: MutableNormalizedObject,
	key: string,
	value: NormalizedValue,
): void => {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	})
}

export const normalizeJsonValue = (value: unknown): NormalizedValue => {
	if (DateTime.isDateTime(value)) {
		return DateTime.formatIso(value)
	}
	if (Array.isArray(value)) {
		return value.map((item) => normalizeJsonValue(item))
	}
	if (typeof value === "object" && value !== null) {
		const out: MutableNormalizedObject = {}
		for (const [key, entry] of Object.entries(value)) {
			if (entry !== undefined) {
				setOwnProperty(out, key, normalizeJsonValue(entry))
			}
		}
		return out
	}
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean" ||
		value === null ||
		value === undefined
	) {
		return value
	}
	return String(value)
}

/** A parsed --transform: a dotted path, optionally ending in a pick of named paths. */
interface TransformQuery {
	readonly path: ReadonlyArray<string>
	readonly pick?: ReadonlyArray<{ readonly key: string; readonly path: ReadonlyArray<string> }>
}

export type ParsedTransform =
	| { readonly _tag: "Supported"; readonly query: TransformQuery }
	| { readonly _tag: "Unsupported"; readonly part: string }

export const SUPPORTED_TRANSFORMS =
	"a dotted path (data.0.id, data.-1.type), # to count or map an array (data.#, data.#.id), and a pick of paths, alone or at a path's end ({id,model:model.id}, data.#.{id,name})"

const UNSUPPORTED_SEGMENT = /[{}[\]"'\\()|*?]|^@/u

const parsePath = (
	text: string,
):
	| { readonly _tag: "Path"; readonly path: ReadonlyArray<string> }
	| { readonly _tag: "Unsupported"; readonly part: string } => {
	const path = text.trim().length === 0 ? [] : text.split(".").map((segment) => segment.trim())
	const bad = path.find((segment) => UNSUPPORTED_SEGMENT.test(segment))
	return bad === undefined ? { _tag: "Path", path } : { _tag: "Unsupported", part: bad }
}

export const parseTransform = (expression: string): ParsedTransform => {
	const trimmed = expression.trim()
	const open = trimmed.indexOf("{")
	if (open === -1) {
		const parsed = parsePath(trimmed)
		return parsed._tag === "Path" ? { _tag: "Supported", query: { path: parsed.path } } : parsed
	}
	const prefix = trimmed.slice(0, open).trim()
	if (prefix.length > 0 && !prefix.endsWith(".")) {
		return { _tag: "Unsupported", part: trimmed }
	}
	if (!trimmed.endsWith("}")) {
		return { _tag: "Unsupported", part: trimmed.slice(open) }
	}
	const head = parsePath(prefix)
	if (head._tag === "Unsupported") {
		return head
	}
	const pick: Array<{ readonly key: string; readonly path: ReadonlyArray<string> }> = []
	for (const entry of trimmed.slice(open + 1, -1).split(",")) {
		const text = entry.trim()
		if (text.length === 0) {
			continue
		}
		const colon = text.indexOf(":")
		const parsed = parsePath(colon === -1 ? text : text.slice(colon + 1))
		if (parsed._tag === "Unsupported") {
			return parsed
		}
		const key = colon === -1 ? (parsed.path.at(-1) ?? "") : text.slice(0, colon).trim()
		if (/[{}[\]"'\\]/u.test(key)) {
			return { _tag: "Unsupported", part: key }
		}
		pick.push({ key, path: parsed.path })
	}
	return { _tag: "Supported", query: { path: head.path, pick } }
}

const evaluatePath = (
	value: NormalizedValue,
	path: ReadonlyArray<string>,
	tail: ((value: NormalizedValue) => NormalizedValue) | undefined,
	start: number = 0,
): NormalizedValue => {
	let current = value
	for (let index = start; index < path.length; index++) {
		if (current === null || current === undefined) {
			return undefined
		}
		const segment = path[index] ?? ""
		if (segment.length === 0) {
			continue
		}
		if (segment === "#") {
			if (!isNormalizedArray(current)) {
				return undefined
			}
			return index === path.length - 1 && tail === undefined
				? current.length
				: current
						.map((item) => evaluatePath(item, path, tail, index + 1))
						.filter((item) => item !== undefined)
		}
		if (isNormalizedArray(current)) {
			if (!/^-?\d+$/.test(segment)) {
				return undefined
			}
			const position = Number(segment)
			current = current[position < 0 ? current.length + position : position]
		} else {
			current =
				isNormalizedObject(current) && Object.hasOwn(current, segment)
					? current[segment]
					: undefined
		}
	}
	return tail === undefined ? current : tail(current)
}

const evaluateQuery = (value: NormalizedValue, query: TransformQuery): NormalizedValue => {
	const pick = query.pick
	if (pick === undefined) {
		return evaluatePath(value, query.path, undefined)
	}
	return evaluatePath(value, query.path, (target) => {
		if (target === null || target === undefined) {
			return undefined
		}
		const picked: MutableNormalizedObject = {}
		for (const entry of pick) {
			setOwnProperty(picked, entry.key, evaluatePath(target, entry.path, undefined))
		}
		return picked
	})
}

const evaluateNormalizedTransform = (
	value: NormalizedValue,
	expression: string,
): NormalizedValue => {
	const parsed = parseTransform(expression)
	return parsed._tag === "Supported" ? evaluateQuery(value, parsed.query) : undefined
}

export const evaluateTransform = (value: unknown, expression: string): NormalizedValue =>
	evaluateNormalizedTransform(normalizeJsonValue(value), expression)

export interface FormatOptions {
	readonly format: OutputFormat
	readonly transform: Option.Option<string>
	readonly rawOutput: boolean
	readonly isTerminal: boolean
	readonly streaming?: boolean
}

export const formatOutput = (value: unknown, options: FormatOptions): string => {
	const normalized = normalizeJsonValue(value)
	const transformed = Option.isSome(options.transform)
		? evaluateNormalizedTransform(normalized, options.transform.value)
		: normalized

	const effectiveFormat =
		options.format === "auto"
			? options.streaming === true
				? "jsonl"
				: options.isTerminal
					? "pretty"
					: "json"
			: options.format

	if (options.rawOutput && typeof transformed === "string") {
		return options.isTerminal ? escapeTerminalControlCharacters(transformed) : transformed
	}
	if (options.rawOutput && (transformed === undefined || transformed === null)) {
		return ""
	}

	if (effectiveFormat === "raw") {
		if (typeof transformed === "string") {
			return options.isTerminal ? escapeTerminalControlCharacters(transformed) : transformed
		}
		if (transformed === undefined) {
			return ""
		}
		if (transformed === null) {
			return "null"
		}
		if (typeof transformed === "number" || typeof transformed === "boolean") {
			return String(transformed)
		}
		return stringifyTerminalSafeJson(transformed)
	}

	const serializable = transformed === undefined ? null : transformed
	if (effectiveFormat === "yaml") {
		const doc = new YAML.Document(serializable)
		if (options.streaming === true && doc.directives !== undefined) {
			doc.directives.docStart = true
		}
		YAML.visit(doc, {
			Scalar(_key, node) {
				if (
					typeof node.value === "string" &&
					(hasUnsafeTerminalCodePoint(node.value) || node.value.startsWith("\uFEFF"))
				) {
					node.type = YAML.Scalar.QUOTE_DOUBLE
				}
			},
		})
		const rendered = doc.toString().replace(/\r?\n$/, "")
		return escapeQuotedTerminalCodePoints(rendered)
	}
	if (effectiveFormat === "pretty") {
		return stringifyTerminalSafeJson(serializable, 2)
	}
	return stringifyTerminalSafeJson(serializable)
}
