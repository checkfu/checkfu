import * as Schema from "effect/Schema"

/** One file of a tree, as a chunk stores it. */
interface ChunkEntry {
	readonly path: string
	readonly sha256: string
	readonly size: number
	readonly mode: number
}

/** A chunk of a tree as its root lists it: its id, its first path and how many entries it holds. */
export interface ChunkRef {
	readonly id: string
	readonly first: string
	readonly count: number
}

/** A chunk cut from a run of entries, before it is stored under its id. */
export interface CutChunk {
	readonly json: string
	readonly first: string
	readonly count: number
}

// An entry ends its chunk when its path hashes to a multiple of this, so a chunk holds this many
// entries on average and a change to one path leaves every other chunk as it was.
const CHUNK_TARGET_ENTRIES = 256
// A chunk is cut at this many UTF-16 code units whatever its paths, so it always fits in one row.
const MAX_CHUNK_CHARS = 256 * 1024

const isSurrogate = (unit: number): boolean => unit >= 0xd8_00 && unit <= 0xdf_ff

/** Orders paths by Unicode code point, which is the byte order of their UTF-8. */
export const comparePaths = (a: string, b: string): number => {
	const shorter = Math.min(a.length, b.length)
	for (let index = 0; index < shorter; index += 1) {
		const left = a.charCodeAt(index)
		const right = b.charCodeAt(index)
		if (left !== right) {
			const leftHigh = isSurrogate(left)
			if (leftHigh !== isSurrogate(right)) {
				return leftHigh ? 1 : -1
			}
			return left - right
		}
	}
	return a.length - b.length
}

const endsChunk = (path: string): boolean => {
	let hash = 0x81_1c_9d_c5
	for (let index = 0; index < path.length; index += 1) {
		hash ^= path.charCodeAt(index)
		hash = Math.imul(hash, 0x01_00_01_93)
	}
	hash ^= hash >>> 16
	hash = Math.imul(hash, 0x85_eb_ca_6b)
	hash ^= hash >>> 13
	hash = Math.imul(hash, 0xc2_b2_ae_35)
	hash ^= hash >>> 16
	return (hash & (CHUNK_TARGET_ENTRIES - 1)) === 0
}

const entryJson = (entry: ChunkEntry): string =>
	JSON.stringify({ path: entry.path, sha256: entry.sha256, size: entry.size, mode: entry.mode })

/**
 * Cuts entries, given in path order, into chunks. Where a chunk ends depends only on the entries
 * since the last cut, so the same entries always make the same chunks.
 */
const makeChunker = () => {
	let open: Array<string> = []
	let first = ""
	let chars = 0
	let closed: Array<CutChunk> = []
	const close = () => {
		closed.push({ json: `[${open.join(",")}]`, first, count: open.length })
		open = []
		chars = 0
	}
	return {
		push: (entry: ChunkEntry): void => {
			const json = entryJson(entry)
			if (open.length === 0) {
				first = entry.path
			}
			open.push(json)
			chars += json.length + 1
			if (endsChunk(entry.path) || chars >= MAX_CHUNK_CHARS) {
				close()
			}
		},
		/** Whether entries wait for a cut: the next entry does not start a chunk. */
		pending: (): boolean => open.length > 0,
		/** The chunks cut so far, and the open one too when `finish` is set. */
		take: (finish: boolean): ReadonlyArray<CutChunk> => {
			if (finish && open.length > 0) {
				close()
			}
			const taken = closed
			closed = []
			return taken
		},
	}
}

/** Cuts entries, given in path order, into chunks. */
export const cutChunks = (entries: Iterable<ChunkEntry>): ReadonlyArray<CutChunk> => {
	const chunker = makeChunker()
	for (const entry of entries) {
		chunker.push(entry)
	}
	return chunker.take(true)
}

const ChunkEntrySchema = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	mode: Schema.Int,
	size: Schema.Finite,
})

/** Reads the entries a chunk stores. */
export const parseChunk: (json: string) => ReadonlyArray<ChunkEntry> = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Array(ChunkEntrySchema)),
)

/** Reads the chunks a tree root lists. */
export const parseRoot: (json: string) => ReadonlyArray<ChunkRef> = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Array(Schema.Struct({ id: Schema.String, first: Schema.String, count: Schema.Int })),
	),
)

/** Writes the root of a tree: its chunks, in path order. */
export const rootJson = (chunks: ReadonlyArray<ChunkRef>): string =>
	JSON.stringify(chunks.map((chunk) => ({ id: chunk.id, first: chunk.first, count: chunk.count })))

/** The index of the chunk that holds `path`, or would hold it: the last one starting at or before it. */
export const chunkIndexOf = (chunks: ReadonlyArray<ChunkRef>, path: string): number => {
	let low = 0
	let high = chunks.length - 1
	let found = 0
	while (low <= high) {
		const middle = (low + high) >>> 1
		const chunk = chunks[middle]
		if (chunk !== undefined && comparePaths(chunk.first, path) <= 0) {
			found = middle
			low = middle + 1
		} else {
			high = middle - 1
		}
	}
	return found
}
