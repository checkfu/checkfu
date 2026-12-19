import { ToolTask, defineExtension, hook } from "@earendil-works/pi-durable"
import type { Extension } from "@earendil-works/pi-durable"
import type { Models } from "@earendil-works/pi-ai/models"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { TurnTiming } from "./TurnContract.ts"

const KEY = "harness-turn-timing"

const Moment = Schema.Struct({ at: Schema.Finite, reported: Schema.Boolean })

const TurnTimingRecord = Schema.Struct({
	operation: Schema.String,
	started_at: Schema.Finite,
	first_token: Schema.optionalKey(Moment),
	first_tool: Schema.optionalKey(Moment),
})
type TurnTimingRecord = typeof TurnTimingRecord.Type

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
	const note = (moment: "first_token" | "first_tool"): void => {
		const record = read()
		if (record === undefined || record[moment] !== undefined) {
			return
		}
		write({ ...record, [moment]: { at: now(), reported: false } })
	}
	const since = (record: TurnTimingRecord, moment: typeof Moment.Type | undefined) =>
		moment === undefined || moment.reported
			? undefined
			: Math.max(0, Math.round(moment.at - record.started_at))
	return {
		start: (operationId: string): void => {
			if (read()?.operation !== operationId) {
				write({ operation: operationId, started_at: now() })
			}
		},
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
 * Decorates a model registry so the first text, thinking or tool-argument delta of a turn's own request is noted, or
 * its whole reply when the provider sent it in one piece.
 */
export const notingFirstDelta = <M extends Models>(
	models: M,
	noted: () => void,
	/** Model requests of subagents, which are not the turn's own. */
	skipped: (providerSessionId: string | undefined) => boolean,
): M => ({
	...models,
	streamSimple: (model, context, options) => {
		const source = models.streamSimple(model, context, options)
		if (skipped(options?.sessionId)) {
			return source
		}
		const original = source[Symbol.asyncIterator].bind(source)
		source[Symbol.asyncIterator] = async function* () {
			let seen = false
			for await (const event of { [Symbol.asyncIterator]: original }) {
				if (
					!seen &&
					(event.type === "text_delta" ||
						event.type === "thinking_delta" ||
						event.type === "toolcall_delta" ||
						event.type === "done")
				) {
					seen = true
					noted()
				}
				yield event
			}
		}
		return source
	},
})

/** An extension noting the start of a turn's first top-level tool call. */
export const firstToolExtension = (noted: () => void): Extension =>
	defineExtension({
		name: "checkfu.first-tool",
		hooks: [
			hook(ToolTask, {
				beforeTool: (call) => {
					if (call.parent === undefined) {
						noted()
					}
					return undefined
				},
			}),
		],
	})
