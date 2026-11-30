import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import { makeModelReceiptCheckpoint } from "../Harness/ModelReceiptCheckpoint.ts"
import type { ModelReceiptStorage } from "../Harness/ModelReceiptCheckpoint.ts"
import type { ModelUsageRecorder, SettleUsageInput } from "./ModelUsageCalls.ts"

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

export type PiUsageRecorder = ModelUsageRecorder & {
	readonly beforeDispatch?: (
		session: SettleUsageInput["session_id"],
		request: string,
	) => Promise<void>
}

export const makePiUsageReceipts = (
	storage: ModelReceiptStorage,
	record: ModelUsageRecorder,
): Required<PiUsageRecorder> & { readonly recover: () => Promise<void> } => {
	const journal = makeModelReceiptCheckpoint(storage, "pi-pending-model-receipt", record)
	let owner: string | undefined
	const recover = async () => {
		if (owner === undefined) {
			await journal.recover()
		}
	}
	const requireOwner = (request: string) => {
		if (owner !== request) {
			throw new Error("The Pi model request no longer owns its receipt.")
		}
	}
	return {
		recover,
		begin: async (input) => {
			await recover()
			if (owner !== undefined) {
				throw new Error("A Pi model request is still active.")
			}
			owner = input.request_id
			try {
				await journal.checkpoint({
					session_id: input.session_id,
					request_id: input.request_id,
					...cancelledRequest,
					close_unadmitted: true,
				})
				await record.begin(input)
			} catch (error) {
				owner = undefined
				throw error
			}
		},
		beforeDispatch: async (session_id, request_id) => {
			requireOwner(request_id)
			await journal.checkpoint({ session_id, request_id, ...unknownRequest })
		},
		settle: async (receipt) => {
			requireOwner(receipt.request_id)
			try {
				await journal.settle(receipt)
			} finally {
				owner = undefined
			}
		},
	}
}
