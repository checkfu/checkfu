import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { emptyTokenCounts } from "../Protocol/Usage.ts"
import type {
	BeginUsageInput,
	ModelUsageRecorder,
	SettleUsageInput,
} from "../Pi/ModelUsageCalls.ts"

type ObjectStorage = WorkerObjectState["storage"]
type ModelReceiptStorage = Pick<ObjectStorage, "sync"> & {
	readonly kv: Pick<ObjectStorage["kv"], "get" | "put" | "delete" | "list">
}

export const cancelledRequest = {
	usage_known: true,
	...emptyTokenCounts,
	cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
} as const

export const unknownRequest = {
	usage_known: false,
	...emptyTokenCounts,
	cost: { type: "unknown", micro_usd: null },
} as const

export type ProviderUsageRecorder = ModelUsageRecorder & {
	readonly beforeDispatch?: (
		session: SettleUsageInput["session_id"],
		request: string,
	) => Promise<void>
}

const unlessAborted = async <A>(work: Promise<A>, signal: AbortSignal | undefined): Promise<A> => {
	const stopped = Promise.withResolvers<never>()
	const stop = () => {
		stopped.reject(new Error("The model request's turn has ended."))
	}
	signal?.addEventListener("abort", stop, { once: true })
	if (signal?.aborted === true) {
		stop()
	}
	try {
		return await Promise.race([work, stopped.promise])
	} finally {
		signal?.removeEventListener("abort", stop)
	}
}

/**
 * Concurrent-safe receipt journal keyed by `request_id` under `key`.
 * Multiple parallel subagent model calls (and concurrent parent + child requests)
 * checkpoint independently without colliding on a single active slot, and DO
 * recovery sweeps any orphaned entries not currently live in this isolate, with the one
 * v0.0.1 kept under `key` itself.
 */
export const makeKeyedProviderUsageReceipts = (
	storage: ModelReceiptStorage,
	key: string,
	record: ModelUsageRecorder,
) => {
	const active = new Set<string>()
	const recovering = new Map<string, Promise<void>>()
	const keyOf = (requestId: string) => `${key}:${requestId}`
	const checkpoint = async (receipt: SettleUsageInput) => {
		const stored = keyOf(receipt.request_id)
		const existing = storage.kv.get<SettleUsageInput>(stored)
		if (existing !== undefined && existing.request_id !== receipt.request_id) {
			throw new Error("A model request receipt is awaiting settlement.")
		}
		storage.kv.put(stored, receipt)
		await storage.sync()
	}
	const acknowledge = async (receipt: SettleUsageInput, stored = keyOf(receipt.request_id)) => {
		const stopped = await record.settle(receipt)
		if (storage.kv.get<SettleUsageInput>(stored)?.request_id === receipt.request_id) {
			storage.kv.delete(stored)
		}
		return stopped
	}
	const recover = async () => {
		const pending: Array<Promise<void>> = []
		for (const [stored, receipt] of storage.kv.list<SettleUsageInput>({ prefix: key })) {
			if (receipt === undefined || active.has(receipt.request_id)) {
				continue
			}
			let task = recovering.get(receipt.request_id)
			if (task === undefined) {
				task = acknowledge(receipt, stored)
					.then(() => undefined)
					.finally(() => {
						recovering.delete(receipt.request_id)
					})
				recovering.set(receipt.request_id, task)
			}
			pending.push(task)
		}
		if (pending.length > 0) {
			await Promise.all(pending)
		}
	}
	const requireActive = (requestId: string) => {
		if (!active.has(requestId)) {
			throw new Error("The model request no longer owns its receipt.")
		}
	}
	return {
		recover,
		begin: async (input: BeginUsageInput, signal?: AbortSignal) => {
			await unlessAborted(recover(), signal)
			if (active.has(input.request_id)) {
				throw new Error("A model request is still active.")
			}
			if (storage.kv.get<SettleUsageInput>(keyOf(input.request_id)) !== undefined) {
				throw new Error("A model request receipt is awaiting settlement.")
			}
			active.add(input.request_id)
			try {
				await checkpoint({
					session_id: input.session_id,
					request_id: input.request_id,
					...cancelledRequest,
					close_unadmitted: true,
				})
				signal?.throwIfAborted()
				return await record.begin(input, signal)
			} catch (error) {
				active.delete(input.request_id)
				throw error
			}
		},
		beforeDispatch: async (session_id: SettleUsageInput["session_id"], request_id: string) => {
			requireActive(request_id)
			await checkpoint({ session_id, request_id, ...unknownRequest })
		},
		settle: async (receipt: SettleUsageInput) => {
			requireActive(receipt.request_id)
			try {
				await checkpoint(receipt)
				return await acknowledge(receipt)
			} finally {
				active.delete(receipt.request_id)
			}
		},
	}
}
