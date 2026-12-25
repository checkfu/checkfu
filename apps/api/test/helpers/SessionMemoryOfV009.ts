import type { MemoryFileInfo } from "../../src/Workspace/SessionMemory.ts"

interface MemoryReceipt {
	readonly stream: string
	readonly version: number
}
type MemoryOutcome =
	| { readonly ok: true; readonly content_sha256: string; readonly receipt: MemoryReceipt | null }
	| { readonly ok: false; readonly code: string; readonly message: string }
type PendingReceipts = Readonly<Record<string, ReadonlyArray<MemoryReceipt>>>
type Write<How> = (name: string, path: string, content: string, how: How) => Promise<MemoryOutcome>

interface Calls {
	readonly list: (
		name: string,
		after: ReadonlyArray<MemoryReceipt>,
	) => Promise<ReadonlyArray<MemoryFileInfo> | "busy">
	readonly write: Write<boolean>
	readonly replace: Write<string>
}

const readValue = <A>(value: A | "busy"): A => {
	if (value === "busy") {
		throw new Error("busy")
	}
	return value
}

/** How a session object of v0.0.9 writes and lists memories: its own code, without the other calls. */
export const makeSessionMemoryOfV009 = (
	calls: Calls,
	store: {
		readonly get: () => PendingReceipts | undefined
		readonly put: (pending: PendingReceipts) => void
	},
) => {
	const pendingFor = (name: string): ReadonlyArray<MemoryReceipt> => {
		const held = store.get() ?? {}
		return Object.hasOwn(held, name) ? (held[name] ?? []) : []
	}
	const keep = (name: string, receipts: ReadonlyArray<MemoryReceipt>): void => {
		const others = Object.entries(store.get() ?? {}).filter(([held]) => held !== name)
		store.put(Object.fromEntries(receipts.length === 0 ? others : [...others, [name, receipts]]))
	}
	const recordReceipt = (name: string, outcome: MemoryOutcome): MemoryOutcome => {
		if (outcome.ok && outcome.receipt !== null) {
			const { receipt } = outcome
			const held = pendingFor(name)
			if (
				!held.some((other) => other.stream === receipt.stream && other.version >= receipt.version)
			) {
				keep(name, [...held.filter((other) => other.stream !== receipt.stream), receipt])
			}
		}
		return outcome
	}
	return {
		list: async (name: string) => {
			const asked = pendingFor(name)
			const listed = readValue(await calls.list(name, asked))
			const held = pendingFor(name)
			const covered = new Map<string, number>()
			for (const { stream, version } of asked) {
				const previous = covered.get(stream)
				if (previous === undefined || version > previous) {
					covered.set(stream, version)
				}
			}
			const remaining = held.filter(({ stream, version }) => {
				const shown = covered.get(stream)
				return shown === undefined || version > shown
			})
			if (remaining.length !== held.length) {
				keep(name, remaining)
			}
			return listed
		},
		write: async (name: string, path: string, content: string, how: boolean) =>
			recordReceipt(name, await calls.write(name, path, content, how)),
		replace: async (name: string, path: string, content: string, expected: string) =>
			recordReceipt(name, await calls.replace(name, path, content, expected)),
	}
}
