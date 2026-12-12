import type { DurableObjectStorage } from "@cloudflare/workers-types"
import type { ModelUsage } from "../Protocol/SessionFields.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"

export const TOOL_LIMIT_MESSAGE = "The harness reached its tool call limit."

export const toolLimitFailure = (usage?: ModelUsage) =>
	failedHarnessTurn("tool_limit", TOOL_LIMIT_MESSAGE, false, usage)

const key = (operationId: string) => `harness-tool-limit:${operationId}`
const MAX_CACHED_OPERATIONS = 64

export const toolLimitLog = (
	kv: Pick<DurableObjectStorage["kv"], "get" | "put"> &
		Partial<Pick<DurableObjectStorage["kv"], "delete">>,
) => {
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
