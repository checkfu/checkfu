import type { DurableObjectStorage } from "@cloudflare/workers-types"
import { ToolTask, defineExtension, hook } from "@earendil-works/pi-durable"
import * as Schema from "effect/Schema"
import { REPLAYED, NOT_RECORDED, TurnReplayCall } from "../Protocol/TurnReplay.ts"

const REPLAY_KEY = "turn-replay"
const REPLAY_CALLS_KEY = "turn-replay:calls"

const ReplayProgress = Schema.Struct({
	operationId: Schema.String,
	/** Which recorded call answered each call so far, by call id, so a call run again gets the same answer. */
	answered: Schema.Record(Schema.String, Schema.Int),
})
const decodeProgress = Schema.decodeUnknownOption(ReplayProgress)
const decodeCalls = Schema.decodeUnknownOption(Schema.Array(TurnReplayCall))

interface ReplayState {
	readonly operationId: string
	readonly calls: ReadonlyArray<TurnReplayCall>
	readonly answered: Readonly<Record<string, number>>
}

/**
 * The recorded calls of the one turn being replayed, kept in the session's KV: a small progress entry names the
 * operation, so a turn that is not a replay reads only that, and the next replay replaces both.
 */
export const replayLog = (kv: Pick<DurableObjectStorage["kv"], "get" | "put">) => {
	let calls:
		| { readonly operationId: string; readonly calls: ReadonlyArray<TurnReplayCall> }
		| undefined
	const read = (operationId: string): ReplayState | undefined => {
		const progress = decodeProgress(kv.get(REPLAY_KEY))
		if (progress._tag === "None" || progress.value.operationId !== operationId) {
			return undefined
		}
		if (calls?.operationId !== operationId) {
			const stored = decodeCalls(kv.get(REPLAY_CALLS_KEY))
			if (stored._tag === "None") {
				return undefined
			}
			calls = { operationId, calls: stored.value }
		}
		return { ...progress.value, calls: calls.calls }
	}
	return {
		read,
		start: (operationId: string, recorded: ReadonlyArray<TurnReplayCall>) => {
			if (read(operationId) === undefined) {
				kv.put(REPLAY_CALLS_KEY, recorded)
				kv.put(REPLAY_KEY, { operationId, answered: {} })
				calls = { operationId, calls: recorded }
			}
		},
		answer: (operationId: string, callId: string, index: number) => {
			const state = read(operationId)
			if (state !== undefined) {
				kv.put(REPLAY_KEY, { operationId, answered: { ...state.answered, [callId]: index } })
			}
		},
	}
}

const sameInput = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

interface ReplayOptions {
	readonly operationId: () => string | null
	readonly log: ReturnType<typeof replayLog>
}

/** Blocks every top-level call of a replayed turn before it runs, ahead of any gate that would ask about it. */
export const replayGateExtension = (options: ReplayOptions) =>
	defineExtension({
		name: "checkfu.replay-gate",
		hooks: [
			hook(ToolTask, {
				beforeTool: (call) => {
					const operationId = options.operationId()
					return call.parent === undefined &&
						operationId !== null &&
						options.log.read(operationId) !== undefined
						? { block: REPLAYED }
						: undefined
				},
			}),
		],
	})

/**
 * Answers every top-level call of a replayed turn from its recording, after every other hook: the first recorded
 * call of the same name and arguments not yet used, or an error when the recording has none.
 */
export const replayAnswersExtension = (options: ReplayOptions) =>
	defineExtension({
		name: "checkfu.replay-answers",
		hooks: [
			hook(ToolTask, {
				afterTool: (call, result) => {
					const operationId = options.operationId()
					const state = operationId === null ? undefined : options.log.read(operationId)
					if (operationId === null || state === undefined || call.parent !== undefined) {
						return undefined
					}
					const used = new Set(Object.values(state.answered))
					const index =
						state.answered[call.id] ??
						state.calls.findIndex(
							(recorded, at) =>
								!used.has(at) &&
								recorded.name === call.name &&
								sameInput(recorded.input, call.arguments),
						)
					const recorded = index < 0 ? undefined : state.calls[index]
					if (recorded === undefined) {
						return {
							...result,
							output: [{ type: "text", text: NOT_RECORDED }],
							isError: true,
							diagnostics: [],
						}
					}
					options.log.answer(operationId, call.id, index)
					return {
						...result,
						output: [{ type: "text", text: recorded.content }],
						isError: recorded.is_error,
						diagnostics: [],
					}
				},
			}),
		],
	})
