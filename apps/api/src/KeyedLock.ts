import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"

/** Runs the effects of one key one after another, and those of different keys side by side. */
export const makeKeyedLock = () => {
	const locks = new Map<string, { readonly lock: Semaphore.Semaphore; holders: number }>()
	return <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
		Effect.acquireUseRelease(
			Effect.sync(() => {
				const entry = locks.get(key) ?? { lock: Semaphore.makeUnsafe(1), holders: 0 }
				entry.holders += 1
				locks.set(key, entry)
				return entry
			}),
			(entry) => entry.lock.withPermit(effect),
			(entry) =>
				Effect.sync(() => {
					entry.holders -= 1
					if (entry.holders === 0) {
						locks.delete(key)
					}
				}),
		)
}
