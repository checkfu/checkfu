import type { DurableObjectStorage } from "@cloudflare/workers-types"
import { MAX_TOOL_CALLS_PER_TURN } from "../Protocol/SessionFields.ts"

/** The reply of a turn ended at its tool call limit. */
export const TOOL_LIMIT_MESSAGE = `I stopped: this turn reached its limit of ${MAX_TOOL_CALLS_PER_TURN} tool calls. Send another message and I will continue from here.`

/** The reply of a turn ended for making the same tool call with the same result too many times in a row. */
export const REPEATED_CALLS_MESSAGE =
	"I stopped: I made the same tool call with the same arguments and got the same result too many times in a row."

const TOOL_LIMIT_KEY = "harness-tool-limit:"
/** Where a turn's reaching the agent's limit of identical tool calls in a row is kept. */
export const REPEATED_CALLS_KEY = "harness-repeated-calls:"
/** Where a turn's stop by a spend limit is kept. */
export const SPEND_STOP_KEY = "harness-spend-stop:"
const MAX_CACHED_OPERATIONS = 64

export const toolLimitLog = (
	kv: Pick<DurableObjectStorage["kv"], "get" | "put"> &
		Partial<Pick<DurableObjectStorage["kv"], "delete">>,
	prefix: string = TOOL_LIMIT_KEY,
) => {
	const key = (operationId: string) => `${prefix}${operationId}`
	const cached = new Map<string, boolean>()
	const remember = (operationId: string, reached: boolean): void => {
		cached.delete(operationId)
		cached.set(operationId, reached)
		if (cached.size > MAX_CACHED_OPERATIONS) {
			const oldest = cached.keys().next().value
			if (oldest !== undefined) {
				cached.delete(oldest)
			}
		}
	}
	return {
		reached: (operationId: string) => {
			const hit = cached.get(operationId)
			if (hit !== undefined) {
				return hit
			}
			const value = kv.get(key(operationId)) === true
			remember(operationId, value)
			return value
		},
		mark: (operationId: string) => {
			kv.put(key(operationId), true)
			remember(operationId, true)
		},
		delete: (operationId: string) => {
			const deleted = kv.delete?.(key(operationId)) ?? false
			cached.delete(operationId)
			return deleted
		},
		clear: () => {
			cached.clear()
		},
	}
}
