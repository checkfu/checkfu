import * as Schema from "effect/Schema"
import { throwIfCallStopped } from "./CallSignal.ts"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const MemoryMountInfo = Schema.Struct({
	name: Schema.String,
	access: Schema.Literals(["read_write", "read_only"]),
})
export type MemoryMountInfo = typeof MemoryMountInfo.Type

const MemoryStat = Schema.Struct({ size: Count, updated_at: Count })
type MemoryStat = typeof MemoryStat.Type

export const MemoryFileInfo = Schema.Struct({ path: Schema.String, ...MemoryStat.fields })
export type MemoryFileInfo = typeof MemoryFileInfo.Type

export const MemoryContent = Schema.Struct({
	content: Schema.String,
	content_sha256: Schema.String,
	updated_at: Count,
})
export type MemoryContent = typeof MemoryContent.Type

const MemoryByteRange = Schema.Struct({ offset: Count, length: Schema.optionalKey(Count) })
export type MemoryByteRange = typeof MemoryByteRange.Type

const MemoryRangeContent = Schema.Struct({
	bytes: Schema.Uint8Array,
	offset: Count,
	...MemoryStat.fields,
})
export type MemoryRangeContent = typeof MemoryRangeContent.Type

export const MemoryErrorCode = Schema.Literals([
	"EROFS",
	"ENOENT",
	"EEXIST",
	"ENOSPC",
	"EINVAL",
	"EISDIR",
	"ENOTDIR",
	"EIO",
])
export type MemoryErrorCode = typeof MemoryErrorCode.Type

export const MemoryReceipt = Schema.Struct({ stream: Schema.String, version: Count })
export type MemoryReceipt = typeof MemoryReceipt.Type

export const MemoryOutcome = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		content_sha256: Schema.String,
		receipt: Schema.NullOr(MemoryReceipt),
	}),
	Schema.Struct({ ok: Schema.Literal(false), code: MemoryErrorCode, message: Schema.String }),
])
export type MemoryOutcome = typeof MemoryOutcome.Type

export const MEMORY_BUSY_MESSAGE = "The memory store is busy. Try again."
const Busy = Schema.Literal("busy")
type ReadResult<A> = A | typeof Busy.Type

const readValue = <A>(value: ReadResult<A>): A => {
	if (value === "busy") {
		throw Object.assign(new Error(MEMORY_BUSY_MESSAGE), { code: "EIO" })
	}
	return value
}

const Session = Schema.String
const StoreName = Schema.String
const Path = Schema.String

export const SessionMemoryCalls = {
	memoryMounts: { args: Schema.Tuple([Session]), result: Schema.Array(MemoryMountInfo) },
	memoryList: {
		args: Schema.Tuple([Session, StoreName, Schema.Array(MemoryReceipt)]),
		result: Schema.Union([Schema.Array(MemoryFileInfo), Busy]),
	},
	memoryStat: {
		args: Schema.Tuple([Session, StoreName, Path]),
		result: Schema.Union([Schema.NullOr(MemoryStat), Busy]),
	},
	memoryRead: {
		args: Schema.Tuple([Session, StoreName, Path]),
		result: Schema.Union([Schema.NullOr(MemoryContent), Busy]),
	},
	memoryReadRange: {
		args: Schema.Tuple([Session, StoreName, Path, MemoryByteRange]),
		result: Schema.Union([Schema.NullOr(MemoryRangeContent), Busy]),
	},
	memoryWrite: {
		args: Schema.Tuple([Session, StoreName, Path, Schema.String, Schema.Boolean]),
		result: MemoryOutcome,
	},
	memoryReplace: {
		args: Schema.Tuple([Session, StoreName, Path, Schema.String, Schema.String]),
		result: MemoryOutcome,
	},
	memoryRemove: {
		args: Schema.Tuple([Session, StoreName, Path, Schema.NullOr(Schema.String)]),
		result: MemoryOutcome,
	},
}

export interface SessionMemory {
	readonly mounts: (fresh?: boolean) => Promise<ReadonlyArray<MemoryMountInfo>>
	readonly stat: (name: string, path: string) => Promise<MemoryStat | null>
	readonly list: (name: string) => Promise<ReadonlyArray<MemoryFileInfo>>
	readonly read: (name: string, path: string) => Promise<MemoryContent | null>
	readonly readRange: (
		name: string,
		path: string,
		range: MemoryByteRange,
	) => Promise<MemoryRangeContent | null>
	readonly write: (
		name: string,
		path: string,
		content: string,
		exclusive: boolean,
	) => Promise<MemoryOutcome>
	readonly replace?: (
		name: string,
		path: string,
		content: string,
		expected: string,
	) => Promise<MemoryOutcome>
	readonly remove: (name: string, path: string, expected: string | null) => Promise<MemoryOutcome>
}

export interface SessionMemoryCalls {
	readonly mounts: () => ReturnType<SessionMemory["mounts"]>
	readonly stat: (name: string, path: string) => Promise<ReadResult<MemoryStat | null>>
	readonly list: (
		name: string,
		after: ReadonlyArray<MemoryReceipt>,
	) => Promise<ReadResult<ReadonlyArray<MemoryFileInfo>>>
	readonly read: (name: string, path: string) => Promise<ReadResult<MemoryContent | null>>
	readonly readRange: (
		name: string,
		path: string,
		range: MemoryByteRange,
	) => Promise<ReadResult<MemoryRangeContent | null>>
	readonly write: SessionMemory["write"]
	readonly replace?: NonNullable<SessionMemory["replace"]>
	readonly remove: SessionMemory["remove"]
}

export type PendingReceipts = Readonly<Record<string, ReadonlyArray<MemoryReceipt>>>

export interface PendingReceiptStore {
	readonly get: () => PendingReceipts | undefined
	readonly put: (pending: PendingReceipts) => void
}

const MOUNTS_FRESH_MS = 10_000

export const makeSessionMemory = (
	calls: SessionMemoryCalls,
	store: PendingReceiptStore,
	now: () => number = Date.now,
): SessionMemory => {
	let cached: ReturnType<SessionMemory["mounts"]> | undefined
	let expiresAt = 0
	const mounts: SessionMemory["mounts"] = (fresh) => {
		if (fresh === true) {
			return calls.mounts()
		}
		if (cached === undefined || now() >= expiresAt) {
			expiresAt = Infinity
			cached = Promise.resolve()
				.then(() => calls.mounts())
				.then(
					(value) => {
						expiresAt = now() + MOUNTS_FRESH_MS
						return value
					},
					(error: unknown) => {
						cached = undefined
						throw error
					},
				)
		}
		return cached
	}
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
	const replaceCall = calls.replace
	return {
		mounts,
		stat: async (name, path) => readValue(await calls.stat(name, path)),
		read: async (name, path) => readValue(await calls.read(name, path)),
		readRange: async (name, path, range) => readValue(await calls.readRange(name, path, range)),
		remove: (name, path, expected) => {
			throwIfCallStopped()
			return calls.remove(name, path, expected)
		},
		list: async (name) => {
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
		write: async (name, path, content, exclusive) => {
			throwIfCallStopped()
			return recordReceipt(name, await calls.write(name, path, content, exclusive))
		},
		...(replaceCall === undefined
			? {}
			: {
					replace: async (name: string, path: string, content: string, expected: string) => {
						throwIfCallStopped()
						return recordReceipt(name, await replaceCall(name, path, content, expected))
					},
				}),
	}
}
