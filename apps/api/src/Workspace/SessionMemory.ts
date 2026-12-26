import * as Schema from "effect/Schema"
import { throwIfCallStopped } from "./CallSignal.ts"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const MemoryMountInfo = Schema.Struct({
	name: Schema.String,
	/** The store's ID; an API of before this field leaves it out. */
	id: Schema.optionalKey(Schema.String),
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

export const MemoryOutcome = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		content_sha256: Schema.String,
		/** Read by session objects of v0.0.9, which fail without it; drop it once none can still run. */
		receipt: Schema.Null,
	}),
	Schema.Struct({ ok: Schema.Literal(false), code: MemoryErrorCode, message: Schema.String }),
])
export type MemoryOutcome = typeof MemoryOutcome.Type

export const MEMORY_BUSY_MESSAGE = "The memory store is busy. Try again."

const Session = Schema.String
const StoreName = Schema.String
const Path = Schema.String
/** The store a change is for, whatever folder it has now; without it the change goes by the folder's name. */
const ChangedStore = Schema.optionalKey(Schema.String)

export const SessionMemoryCalls = {
	memoryMounts: { args: Schema.Tuple([Session]), result: Schema.Array(MemoryMountInfo) },
	memoryList: {
		args: Schema.Tuple([Session, StoreName]),
		result: Schema.Array(MemoryFileInfo),
	},
	memoryStat: {
		args: Schema.Tuple([Session, StoreName, Path]),
		result: Schema.NullOr(MemoryStat),
	},
	memoryRead: {
		args: Schema.Tuple([Session, StoreName, Path]),
		result: Schema.NullOr(MemoryContent),
	},
	memoryReadRange: {
		args: Schema.Tuple([Session, StoreName, Path, MemoryByteRange]),
		result: Schema.NullOr(MemoryRangeContent),
	},
	memoryWrite: {
		args: Schema.Tuple([Session, StoreName, Path, Schema.String, Schema.Boolean, ChangedStore]),
		result: MemoryOutcome,
	},
	memoryReplace: {
		args: Schema.Tuple([Session, StoreName, Path, Schema.String, Schema.String, ChangedStore]),
		result: MemoryOutcome,
	},
	memoryRemove: {
		args: Schema.Tuple([Session, StoreName, Path, Schema.NullOr(Schema.String), ChangedStore]),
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
		storeId?: string,
	) => Promise<MemoryOutcome>
	readonly replace?: (
		name: string,
		path: string,
		content: string,
		expected: string,
		storeId?: string,
	) => Promise<MemoryOutcome>
	readonly remove: (
		name: string,
		path: string,
		expected: string | null,
		storeId?: string,
	) => Promise<MemoryOutcome>
}

export interface SessionMemoryCalls {
	readonly mounts: () => ReturnType<SessionMemory["mounts"]>
	readonly stat: (name: string, path: string) => Promise<MemoryStat | null>
	readonly list: SessionMemory["list"]
	readonly read: (name: string, path: string) => Promise<MemoryContent | null>
	readonly readRange: (
		name: string,
		path: string,
		range: MemoryByteRange,
	) => Promise<MemoryRangeContent | null>
	readonly write: SessionMemory["write"]
	readonly replace?: NonNullable<SessionMemory["replace"]>
	readonly remove: SessionMemory["remove"]
}

const MOUNTS_FRESH_MS = 10_000

export const makeSessionMemory = (
	calls: SessionMemoryCalls,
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
	const replaceCall = calls.replace
	return {
		mounts,
		stat: (name, path) => calls.stat(name, path),
		read: (name, path) => calls.read(name, path),
		readRange: (name, path, range) => calls.readRange(name, path, range),
		remove: (name, path, expected, storeId) => {
			throwIfCallStopped()
			return calls.remove(name, path, expected, storeId)
		},
		list: (name) => calls.list(name),
		write: async (name, path, content, exclusive, storeId) => {
			throwIfCallStopped()
			return calls.write(name, path, content, exclusive, storeId)
		},
		...(replaceCall === undefined
			? {}
			: {
					replace: async (
						name: string,
						path: string,
						content: string,
						expected: string,
						storeId?: string,
					) => {
						throwIfCallStopped()
						return replaceCall(name, path, content, expected, storeId)
					},
				}),
	}
}
