import type { ListOptions, ObjectStorage } from "alchemy/Workers/ObjectHost"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Semaphore from "effect/Semaphore"

const inRange = (key: string, options: ListOptions) =>
	(options.prefix === undefined || key.startsWith(options.prefix)) &&
	(options.start === undefined || key >= options.start) &&
	(options.startAfter === undefined || key > options.startAfter) &&
	(options.end === undefined || key < options.end)

type Entries = Map<string, unknown>

interface Transaction {
	readonly owner: number
	entries: Entries
	active: boolean
}

const checkOwner = (transaction: Transaction, fiberId: number): void => {
	if (!transaction.active) {
		throw new Error("The memory storage transaction has ended.")
	}
	if (transaction.owner !== fiberId) {
		throw new Error("A memory storage transaction cannot be used by another fiber.")
	}
}

const Transactions = Context.Reference<ReadonlyMap<symbol, Transaction>>(
	"checkfu/MemoryObjectStorage/Transactions",
	{ defaultValue: () => new Map() },
)

export const makeMemoryObjectStorage = (): ObjectStorage & {
	readonly peek: <T>(key: string) => T | undefined
} => {
	const owner = Symbol()
	const writes = Semaphore.makeUnsafe(1)
	let committed: Entries = new Map()

	const access = <A>(transaction: Transaction, run: (entries: Entries) => A) =>
		Effect.withFiberSucceed((fiber) => {
			checkOwner(transaction, fiber.id)
			return run(transaction.entries)
		})

	const read = <A>(run: (entries: Entries) => A): Effect.Effect<A> =>
		Effect.flatMap(Transactions, (transactions) => {
			const transaction = transactions.get(owner)
			return transaction === undefined
				? Effect.sync(() => run(committed))
				: access(transaction, run)
		})

	const write = <A>(run: (entries: Entries) => A): Effect.Effect<A> =>
		Effect.flatMap(Transactions, (transactions) => {
			const transaction = transactions.get(owner)
			return transaction === undefined
				? writes.withPermit(Effect.sync(() => run(committed)))
				: access(transaction, run)
		})

	return {
		peek: <T>(key: string) => structuredClone(committed.get(key)) as T | undefined,
		get: <T>(key: string) => read((entries) => structuredClone(entries.get(key)) as T | undefined),
		put: ((keyOrEntries: string | Record<string, unknown>, value?: unknown) =>
			write((entries) => {
				if (typeof keyOrEntries === "string") {
					entries.set(keyOrEntries, structuredClone(value))
					return
				}
				for (const [key, entry] of Object.entries(keyOrEntries)) {
					entries.set(key, structuredClone(entry))
				}
			})) as ObjectStorage["put"],
		delete: ((keyOrKeys: string | ReadonlyArray<string>) =>
			write((entries) =>
				typeof keyOrKeys === "string"
					? entries.delete(keyOrKeys)
					: keyOrKeys.filter((key) => entries.delete(key)).length,
			)) as ObjectStorage["delete"],
		list: <T>(options: ListOptions = {}) =>
			read((entries) => {
				const sorted = [...entries.keys()]
					.filter((key) => inRange(key, options))
					.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
				const ordered = options.reverse === true ? sorted.toReversed() : sorted
				const taken = options.limit === undefined ? ordered : ordered.slice(0, options.limit)
				return new Map(taken.map((key) => [key, structuredClone(entries.get(key)) as T]))
			}),
		transaction: (effect) =>
			Effect.flatMap(Transactions, (transactions) => {
				const parent = transactions.get(owner)
				const run = Effect.withFiber((fiber) => {
					if (parent !== undefined) {
						checkOwner(parent, fiber.id)
					}
					const staged: Transaction = {
						owner: fiber.id,
						entries: new Map(parent?.entries ?? committed),
						active: true,
					}
					const active = new Map(transactions).set(owner, staged)
					return Effect.onExit(Effect.provideService(effect, Transactions, active), (exit) =>
						Effect.sync(() => {
							staged.active = false
							if (Exit.isFailure(exit)) {
								return
							}
							if (parent === undefined) {
								committed = staged.entries
							} else {
								parent.entries = staged.entries
							}
						}),
					)
				})
				return parent === undefined ? writes.withPermit(run) : run
			}),
	}
}
