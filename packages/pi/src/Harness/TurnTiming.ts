import { ToolTask, defineExtension, hook } from "@earendil-works/pi-durable"
import type { Extension } from "@earendil-works/pi-durable"
import type { Models } from "@earendil-works/pi-ai/models"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { TurnTiming } from "./TurnContract.ts"

const KEY = "turn-timing"

const Moment = Schema.Struct({ at: Schema.Finite, reported: Schema.Boolean })

const TurnTimingRecord = Schema.Struct({
	operation: Schema.String,
	started_at: Schema.Finite,
	segment: Schema.optionalKey(Schema.Int),
	progress_at: Schema.optionalKey(Schema.Finite),
	idled: Schema.optionalKey(Schema.Boolean),
	first_token: Schema.optionalKey(Moment),
	first_tool: Schema.optionalKey(Moment),
})
type TurnTimingRecord = typeof TurnTimingRecord.Type

export const DEFAULT_TURN_IDLE_MS = 600_000

const decodeRecord = Schema.decodeUnknownOption(TurnTimingRecord)

/**
 * When the turn of an operation started, and when its first streamed delta and its first tool call came. Each moment
 * is written once, kept across a restart of the object, and reported once, so a turn that pauses and goes on writes
 * each metric once.
 */
export const turnTimingLog = (
	kv: {
		readonly get: (key: string) => Schema.Json | undefined
		readonly put: (key: string, value: Schema.Json) => void
	},
	now: () => number = Date.now,
) => {
	let loaded = false
	// The request and its retry timer live only in this object. A reopen inherits only durable progress.
	let requestUntil = 0
	let cached: TurnTimingRecord | undefined
	const read = (): TurnTimingRecord | undefined => {
		if (!loaded) {
			cached = Option.getOrUndefined(decodeRecord(kv.get(KEY)))
			loaded = true
		}
		return cached
	}
	const write = (record: TurnTimingRecord): void => {
		kv.put(KEY, record)
		cached = record
	}
	const note = (moment?: "first_token" | "first_tool"): void => {
		const record = read()
		if (record === undefined || record.idled) {
			return
		}
		requestUntil = 0
		const at = now()
		const first = moment !== undefined && record[moment] === undefined
		// Bound storage writes on a fast stream. Round up so a restart cannot shorten the window.
		const progress_at = Math.ceil(at / 1000) * 1000
		if (first || progress_at > (record.progress_at ?? record.started_at)) {
			write({ ...record, progress_at, ...(first ? { [moment]: { at, reported: false } } : {}) })
		}
	}
	const since = (record: TurnTimingRecord, moment: typeof Moment.Type | undefined) =>
		moment === undefined || moment.reported
			? undefined
			: Math.max(0, Math.round(moment.at - record.started_at))
	return {
		start: (operationId: string): void => {
			if (read()?.operation !== operationId) {
				requestUntil = 0
				write({ operation: operationId, started_at: now() })
			}
		},
		resume: (operation: string, segment: number): void => {
			const record = read()
			if (record?.operation === operation && segment > (record.segment ?? 1)) {
				requestUntil = 0
				write({ ...record, segment, progress_at: now(), idled: false })
			}
		},
		awaitRequest: (ms: number): void => {
			requestUntil = now() + ms
		},
		remaining: (operation: string, segment: number, limit: number): number | undefined => {
			const record = read()
			return record?.operation === operation && (record.segment ?? 1) === segment
				? Math.max(requestUntil, (record.progress_at ?? record.started_at) + limit) - now()
				: undefined
		},
		interruptOnOpen: (cancelled: (operation: string) => boolean): void => {
			const record = read()
			if (
				record !== undefined &&
				!record.idled &&
				!cancelled(record.operation) &&
				now() - (record.progress_at ?? record.started_at) >= DEFAULT_TURN_IDLE_MS
			) {
				write({ ...record, idled: true })
			}
		},
		expire: (operation: string, segment: number): void => {
			const record = read()
			if (record?.operation === operation && (record.segment ?? 1) === segment) {
				write({ ...record, idled: true })
			}
		},
		expired: (operation: string): boolean => {
			const record = read()
			return record?.operation === operation && record.idled === true
		},
		result: (): void => note(),
		/** Notes the first token of the turn started last; one object runs one turn at a time. */
		token: (): void => note("first_token"),
		/** Notes the first tool call of the turn started last. */
		tool: (): void => note("first_tool"),
		/** The moments of the operation's turn not reported yet, which are then marked reported. */
		report: (operationId: string): TurnTiming | undefined => {
			const record = read()
			if (record?.operation !== operationId) {
				return undefined
			}
			const firstToken = since(record, record.first_token)
			const firstTool = since(record, record.first_tool)
			if (firstToken === undefined && firstTool === undefined) {
				return undefined
			}
			write({
				...record,
				...(record.first_token === undefined
					? {}
					: { first_token: { ...record.first_token, reported: true } }),
				...(record.first_tool === undefined
					? {}
					: { first_tool: { ...record.first_tool, reported: true } }),
			})
			return {
				...(firstToken === undefined ? {} : { first_token_ms: firstToken }),
				...(firstTool === undefined ? {} : { first_tool_ms: firstTool }),
			}
		},
	}
}

export type TurnTimingLog = ReturnType<typeof turnTimingLog>

/**
 * Decorates a model registry so each text, thinking or tool-argument delta of a turn's own request is noted, or
 * its whole reply when the provider sent it in one piece.
 */
export const notingDeltas = <M extends Models>(models: M, noted: () => void): M => ({
	...models,
	streamSimple: (model, context, options) => {
		const source = models.streamSimple(model, context, options)
		const original = source[Symbol.asyncIterator].bind(source)
		source[Symbol.asyncIterator] = async function* () {
			for await (const event of { [Symbol.asyncIterator]: original }) {
				if (
					event.type === "done" ||
					((event.type === "text_delta" ||
						event.type === "thinking_delta" ||
						event.type === "toolcall_delta") &&
						event.delta.length > 0)
				) {
					noted()
				}
				yield event
			}
		}
		return source
	},
})

/** An extension noting top-level tool calls and completed results. */
export const toolTimingExtension = (timing: TurnTimingLog): Extension =>
	defineExtension({
		name: "checkfu.first-tool",
		hooks: [
			hook(ToolTask, {
				afterTool: () => {
					timing.result()
					return undefined
				},
				beforeTool: (call) => {
					if (call.parent === undefined) {
						timing.tool()
					}
					return undefined
				},
			}),
		],
	})
