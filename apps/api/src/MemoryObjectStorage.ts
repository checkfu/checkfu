import type { ListOptions, ObjectStorage } from "alchemy/Workers/ObjectHost"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"

const inRange = (key: string, options: ListOptions) =>
	(options.prefix === undefined || key.startsWith(options.prefix)) &&
	(options.start === undefined || key >= options.start) &&
	(options.startAfter === undefined || key > options.startAfter) &&
	(options.end === undefined || key < options.end)

export const makeMemoryObjectStorage = (): ObjectStorage & {
	readonly peek: <T>(key: string) => T | undefined
} => {
	let entries = new Map<string, unknown>()
	const put = (key: string, value: unknown) => {
		entries.set(key, structuredClone(value))
	}
	return {
		peek: <T>(key: string) => entries.get(key) as T | undefined,
		get: <T>(key: string) =>
			Effect.sync(() => {
				const value = entries.get(key)
				return value === undefined ? undefined : (structuredClone(value) as T)
			}),
		put: ((keyOrEntries: string | Record<string, unknown>, value?: unknown) =>
			Effect.sync(() => {
				if (typeof keyOrEntries === "string") {
					put(keyOrEntries, value)
					return
				}
				for (const [key, entry] of Object.entries(keyOrEntries)) {
					put(key, entry)
				}
			})) as ObjectStorage["put"],
		delete: ((keyOrKeys: string | ReadonlyArray<string>) =>
			Effect.sync(() =>
				typeof keyOrKeys === "string"
					? entries.delete(keyOrKeys)
					: keyOrKeys.filter((key) => entries.delete(key)).length,
			)) as ObjectStorage["delete"],
		list: <T>(options: ListOptions = {}) =>
			Effect.sync(() => {
				const sorted = [...entries.keys()]
					.filter((key) => inRange(key, options))
					.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
				const ordered = options.reverse === true ? sorted.toReversed() : sorted
				const taken = options.limit === undefined ? ordered : ordered.slice(0, options.limit)
				return new Map(taken.map((key) => [key, structuredClone(entries.get(key)) as T]))
			}),
		transaction: (effect) =>
			Effect.suspend(() => {
				const before = new Map(entries)
				return Effect.onExit(effect, (exit) =>
					Effect.sync(() => {
						if (Exit.isFailure(exit)) {
							entries = before
						}
					}),
				)
			}),
	}
}
