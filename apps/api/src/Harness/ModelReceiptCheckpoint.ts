import type { DurableObjectState } from "@alchemy.run/cloudflare"
import type { ModelUsageRecorder, SettleUsageInput } from "../Pi/ModelUsageCalls.ts"

type ObjectStorage = DurableObjectState["Service"]["raw"]["storage"]
export type ModelReceiptStorage = Pick<ObjectStorage, "sync"> & {
	readonly kv: Pick<ObjectStorage["kv"], "get" | "put" | "delete">
}

export const makeModelReceiptCheckpoint = (
	storage: ModelReceiptStorage,
	key: string,
	record: ModelUsageRecorder,
) => {
	let recovering: Promise<void> | undefined
	const pending = () => storage.kv.get<SettleUsageInput>(key)
	const checkpoint = async (receipt: SettleUsageInput) => {
		const existing = pending()
		if (existing !== undefined && existing.request_id !== receipt.request_id) {
			throw new Error("A model request receipt is awaiting settlement.")
		}
		storage.kv.put(key, receipt)
		await storage.sync()
	}
	const acknowledge = async (receipt: SettleUsageInput) => {
		await record.settle(receipt)
		if (pending()?.request_id === receipt.request_id) {
			storage.kv.delete(key)
		}
	}
	return {
		checkpoint,
		settle: async (receipt: SettleUsageInput) => {
			await checkpoint(receipt)
			await acknowledge(receipt)
		},
		// Call only while no live request owns this checkpoint.
		recover: async () => {
			const receipt = pending()
			if (receipt !== undefined) {
				await (recovering ??= acknowledge(receipt).finally(() => {
					recovering = undefined
				}))
			}
		},
	}
}
