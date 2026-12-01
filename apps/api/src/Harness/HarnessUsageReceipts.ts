import type { ModelUsageRecorder } from "../Pi/ModelUsageCalls.ts"
import { makeDeepSeekReceipts } from "./DeepSeek/RequestUsage.ts"
import type { ModelReceiptStorage } from "./ModelReceiptCheckpoint.ts"
import { makeProviderUsageReceipts } from "./ProviderUsageReceipts.ts"

export const makeHarnessUsageReceipts = (
	storage: ModelReceiptStorage,
	record: ModelUsageRecorder,
) => {
	const deepSeek = makeDeepSeekReceipts(storage, record)
	const custom = makeProviderUsageReceipts(storage, "custom-pending-model-receipt", record)
	const openCode = makeProviderUsageReceipts(
		storage,
		"checkfu/opencode/pending-model-receipt",
		record,
	)
	return {
		deepSeek,
		custom,
		openCode,
		recover: async () => {
			await Promise.all([deepSeek.recover(), custom.recover(), openCode.recover()])
		},
	}
}
