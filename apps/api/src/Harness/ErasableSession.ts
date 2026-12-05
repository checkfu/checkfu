import type { HarnessSession } from "@checkfu/harnesses"
import * as Effect from "effect/Effect"

export type ErasableHarnessSession = HarnessSession & {
	readonly eraseConversation: () => Effect.Effect<void>
}

interface ErasableStorage {
	readonly storage: {
		readonly deleteAlarm: () => Promise<void>
		readonly deleteAll: () => Promise<void>
	}
}

export const eraseObjectStorage = (state: ErasableStorage): Effect.Effect<void> =>
	Effect.promise(async () => {
		await state.storage.deleteAlarm()
		await state.storage.deleteAll()
	})
