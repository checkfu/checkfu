import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import type {
	BeginUsageInput,
	ModelUsageRecorder,
	SettleUsageInput,
} from "../Pi/ModelUsageCalls.ts"
import { makeModelReceiptCheckpoint } from "./ModelReceiptCheckpoint.ts"
import type { ModelReceiptStorage } from "./ModelReceiptCheckpoint.ts"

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

export const makeProviderUsageReceipts = (
	storage: ModelReceiptStorage,
	key: string,
	record: ModelUsageRecorder,
) => {
	const journal = makeModelReceiptCheckpoint(storage, key, record)
	let owner: string | undefined
	const recover = async () => {
		if (owner === undefined) {
			await journal.recover()
		}
	}
	const requireOwner = (request: string) => {
		if (owner !== request) {
			throw new Error("The model request no longer owns its receipt.")
		}
	}
	return {
		recover,
		begin: async (input: BeginUsageInput, assertActive?: () => void) => {
			await recover()
			if (owner !== undefined) {
				throw new Error("A model request is still active.")
			}
			assertActive?.()
			owner = input.request_id
			try {
				await journal.checkpoint({
					session_id: input.session_id,
					request_id: input.request_id,
					...cancelledRequest,
					close_unadmitted: true,
				})
				assertActive?.()
				await record.begin(input)
			} catch (error) {
				owner = undefined
				throw error
			}
		},
		beforeDispatch: async (session_id: SettleUsageInput["session_id"], request_id: string) => {
			requireOwner(request_id)
			await journal.checkpoint({ session_id, request_id, ...unknownRequest })
		},
		settle: async (receipt: SettleUsageInput) => {
			requireOwner(receipt.request_id)
			try {
				await journal.settle(receipt)
			} finally {
				owner = undefined
			}
		},
	}
}
