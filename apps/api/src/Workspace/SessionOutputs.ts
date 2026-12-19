import {
	MAX_OUTPUT_ENTRIES,
	MAX_OUTPUT_FILES,
	MAX_OUTPUT_FILE_BYTES,
	SESSION_OUTPUTS_PATH,
} from "./WorkspacePolicy.ts"
export {
	MAX_OUTPUT_ENTRIES,
	MAX_OUTPUT_FILES,
	MAX_OUTPUT_FILE_BYTES,
	SESSION_OUTPUTS_PATH,
} from "./WorkspacePolicy.ts"
import { MAX_ARTIFACT_PATH_LENGTH } from "@checkfu/sdk/Limits"
import type { Workspace } from "@cloudflare/computer"
import * as Predicate from "effect/Predicate"
import * as Hex from "effect/encoding/Hex"
import * as Schema from "effect/Schema"
import { ArtifactPath } from "../Artifacts/ArtifactFiles.ts"

import { NonNegativeInt } from "@checkfu/sdk/Schemas"

export const MAX_OUTPUT_READ_BATCH_BYTES = 4 * 1024 * 1024

export const OutputRead = Schema.Struct({
	path: Schema.String,
	size: NonNegativeInt,
	offset: Schema.optionalKey(NonNegativeInt),
	length: Schema.optionalKey(NonNegativeInt),
})
export type OutputRead = typeof OutputRead.Type

export const OutputFile = Schema.Struct({
	path: Schema.String,
	size: NonNegativeInt,
	sha256: Schema.String,
})
export type OutputFile = typeof OutputFile.Type

export const OutputSkipped = Schema.Struct({ path: Schema.String, reason: Schema.String })
export type OutputSkipped = typeof OutputSkipped.Type

export const OutputsListing = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		files: Schema.Array(OutputFile),
		skipped: Schema.Array(OutputSkipped),
	}),
	Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
])
export type OutputsListing = typeof OutputsListing.Type

export const OutputBytes = Schema.Struct({ path: Schema.String, bytes: Schema.Uint8Array })
export type OutputBytes = typeof OutputBytes.Type

export const OutputEntry = Schema.Struct({
	path: Schema.String,
	type: Schema.String,
	size: NonNegativeInt,
})

export interface OutputHash {
	readonly size: number
	readonly sha256: string
}

export interface OutputFiles {
	readonly list: (limit: number) => Promise<ReadonlyArray<typeof OutputEntry.Type>>
	readonly read: (path: string, limit: number) => Promise<Uint8Array<ArrayBuffer>>
	readonly inspect?: (path: string, limit: number) => Promise<Uint8Array<ArrayBuffer> | "too_large">
	readonly hash?: (path: string, limit: number) => Promise<OutputHash | "too_large">
	readonly readRange?: (
		path: string,
		offset: number,
		length: number,
	) => Promise<Uint8Array<ArrayBuffer>>
}

const HASH_CHUNK_BYTES = 1024 * 1024

type DigestStreamConstructor = new (
	algorithm: string,
) => WritableStream<ArrayBufferView> & { readonly digest: Promise<ArrayBuffer> }

const makeStreamingSha256 = async () => {
	const DigestStreamCtor = (crypto as { readonly DigestStream?: DigestStreamConstructor })
		.DigestStream
	if (typeof DigestStreamCtor === "function") {
		const sink = new DigestStreamCtor("SHA-256")
		const writer = sink.getWriter()
		return {
			update: async (chunk: Uint8Array) => {
				await writer.write(chunk)
			},
			finish: async (): Promise<string> => {
				await writer.close()
				return Hex.encode(new Uint8Array(await sink.digest))
			},
		}
	}
	const { Hash } = await import("fast-sha256")
	const hasher = new Hash()
	return {
		update: async (chunk: Uint8Array) => {
			hasher.update(chunk)
		},
		finish: async (): Promise<string> => Hex.encode(hasher.digest()),
	}
}

const isArtifactPath = Schema.is(ArtifactPath)

export const makeStoredOutputFiles = (
	workspace: Workspace,
	root = SESSION_OUTPUTS_PATH,
): OutputFiles => {
	const provider = workspace.provider()
	const directory = (path: string): void => {
		if (!provider.lstatSync(path).isDirectory()) {
			throw Object.assign(new Error("Expected an output directory."), { code: "ENOTDIR" })
		}
	}
	const outputRoot = (): void => {
		let path = ""
		for (const part of root.slice(1).split("/")) {
			path += `/${part}`
			directory(path)
		}
	}
	const locateOutput = (path: string) => {
		if (!isArtifactPath(path)) {
			throw new Error("Invalid output path.")
		}
		// The checks and bounded range read run synchronously on the local SQLite store.
		outputRoot()
		const parts = path.split("/")
		let parent = root
		for (const part of parts.slice(0, -1)) {
			parent += `/${part}`
			directory(parent)
		}
		const file = `${root}/${path}`
		const stat = provider.lstatSync(file)
		if (!stat.isFile() || stat.nlink !== 1) {
			throw Object.assign(new Error("Expected a regular output file."), { code: "EAGAIN" })
		}
		return { file, size: stat.size }
	}
	const readOutput = ({ file, size }: ReturnType<typeof locateOutput>, limit: number) => {
		const bytes = provider.readRangeSync(file, 0, limit)
		if (bytes.byteLength !== Math.min(size, limit)) {
			throw Object.assign(new Error("Output size changed during capture."), { code: "EAGAIN" })
		}
		return Uint8Array.from(bytes)
	}
	const readRangeOutput = (
		{ file, size }: ReturnType<typeof locateOutput>,
		offset: number,
		length: number,
	) => {
		const expected = Math.min(Math.max(0, size - offset), length)
		const bytes = provider.readRangeSync(file, offset, expected)
		if (bytes.byteLength !== expected) {
			throw Object.assign(new Error("Output size changed during capture."), { code: "EAGAIN" })
		}
		return Uint8Array.from(bytes)
	}
	return {
		list: async (limit) => {
			outputRoot()
			const entries: Array<typeof OutputEntry.Type> = []
			const walk = (parent: string) => {
				for (const { name, type } of provider.readdirEntriesSync(`${root}${parent}`)) {
					const relative = `${parent}/${name}`
					const stat = type === "file" ? provider.lstatSync(`${root}${relative}`) : undefined
					const pruned =
						type === "dir" && Array.from(relative.slice(1)).length > MAX_ARTIFACT_PATH_LENGTH
					entries.push({
						path: relative.slice(1),
						type: pruned
							? "pruned_directory"
							: stat !== undefined && stat.nlink !== 1
								? "other"
								: type,
						size: stat?.size ?? 0,
					})
					if (entries.length === limit) {
						return
					}
					if (type === "dir" && !pruned) {
						walk(relative)
						if (entries.length === limit) {
							return
						}
					}
				}
			}
			walk("")
			return entries
		},
		read: async (path, limit) => readOutput(locateOutput(path), limit),
		inspect: async (path, limit) => {
			const output = locateOutput(path)
			return output.size > limit ? "too_large" : readOutput(output, limit)
		},
		hash: async (path, limit) => {
			const output = locateOutput(path)
			if (output.size > limit) {
				return "too_large"
			}
			const hasher = await makeStreamingSha256()
			if (output.size === 0) {
				const empty = provider.readRangeSync(output.file, 0, 0)
				if (empty.byteLength !== 0) {
					throw Object.assign(new Error("Output size changed during capture."), { code: "EAGAIN" })
				}
			} else {
				for (let offset = 0; offset < output.size; offset += HASH_CHUNK_BYTES) {
					const expected = Math.min(HASH_CHUNK_BYTES, output.size - offset)
					const chunk = provider.readRangeSync(output.file, offset, expected)
					if (chunk.byteLength !== expected) {
						throw Object.assign(new Error("Output size changed during capture."), {
							code: "EAGAIN",
						})
					}
					await hasher.update(chunk)
				}
			}
			const after = locateOutput(path)
			if (after.size !== output.size) {
				throw Object.assign(new Error("Output size changed during capture."), { code: "EAGAIN" })
			}
			return { size: output.size, sha256: await hasher.finish() }
		},
		readRange: async (path, offset, length) => readRangeOutput(locateOutput(path), offset, length),
	}
}

const refused = (reason: string): OutputsListing => ({ ok: false, reason })

const SHOWN_PATH_LENGTH = 128

const printable = (character: string): boolean => {
	const code = character.codePointAt(0) ?? 0
	return code > 0x1f && (code < 0x7f || code > 0x9f) && code !== 0x20_28 && code !== 0x20_29
}

const shownPath = (path: string): string =>
	Array.from(path.toWellFormed())
		.slice(0, SHOWN_PATH_LENGTH)
		.map((character) => (printable(character) ? character : "?"))
		.join("") || "?"

const hasCode = (error: unknown, code: string): boolean =>
	Predicate.hasProperty(error, "code") && error.code === code

const changedDuringCapture = (error: unknown): boolean =>
	["ENOENT", "ENOTDIR", "EAGAIN"].some((code) => hasCode(error, code))

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
	Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))

export const makeSessionOutputs = (
	files: {
		readonly list: (
			limit: number,
		) => Promise<ReadonlyArray<Pick<typeof OutputEntry.Type, "path" | "type">>>
		readonly read: OutputFiles["read"]
		readonly inspect?: OutputFiles["inspect"]
		readonly hash?: OutputFiles["hash"]
		readonly readRange?: OutputFiles["readRange"]
	},
	options?: { readonly maxFileBytes?: number },
) => {
	const maxFileBytes = options?.maxFileBytes ?? MAX_OUTPUT_FILE_BYTES
	return {
		list: async (): Promise<OutputsListing> => {
			const entries = await files.list(MAX_OUTPUT_ENTRIES + 1).catch((error: unknown) => {
				if (hasCode(error, "ENOENT")) {
					return []
				}
				if (hasCode(error, "ENOTDIR")) {
					return null
				}
				if (hasCode(error, "EAGAIN")) {
					return false
				}
				throw error
			})
			if (entries === false) {
				return refused("The output directory changed during capture.")
			}
			if (entries === null) {
				return refused(`${SESSION_OUTPUTS_PATH} is a file, not a directory.`)
			}
			const skipped: Array<OutputSkipped> = []
			if (entries.length > MAX_OUTPUT_ENTRIES) {
				skipped.push({
					path: SESSION_OUTPUTS_PATH,
					reason: `More than ${MAX_OUTPUT_ENTRIES} files and directories; only the first ${MAX_OUTPUT_ENTRIES} were looked at.`,
				})
			}
			const paths: Array<string> = []
			for (const entry of entries.slice(0, MAX_OUTPUT_ENTRIES)) {
				if (entry.type === "dir") {
					continue
				}
				if (entry.type === "pruned_directory") {
					skipped.push({
						path: shownPath(entry.path),
						reason: "Directory path too long. Its contents were skipped.",
					})
				} else if (!isArtifactPath(entry.path)) {
					skipped.push({ path: shownPath(entry.path), reason: "This path is not allowed." })
				} else if (entry.type === "file") {
					paths.push(entry.path)
				} else {
					skipped.push({ path: entry.path, reason: "Not a regular file." })
				}
			}
			const ordered = paths.toSorted()
			const past = ordered.slice(MAX_OUTPUT_FILES)
			// Each file past the cap is named while the record has room for it, else one line counts them.
			if (skipped.length + past.length <= MAX_OUTPUT_FILES) {
				for (const path of past) {
					skipped.push({ path, reason: `Past the first ${MAX_OUTPUT_FILES} files, in path order.` })
				}
			} else if (past.length > 0) {
				skipped.push({
					path: SESSION_OUTPUTS_PATH,
					reason: `${past.length} files past the first ${MAX_OUTPUT_FILES}, in path order, were not saved.`,
				})
			}

			const listed: Array<OutputFile> = []
			for (const path of ordered.slice(0, MAX_OUTPUT_FILES)) {
				if (files.hash !== undefined) {
					const hashed = await files.hash(path, maxFileBytes).catch((error: unknown) => {
						if (changedDuringCapture(error)) {
							return null
						}
						throw error
					})
					if (hashed === null) {
						skipped.push({ path, reason: "Changed while it was being read." })
					} else if (hashed === "too_large" || hashed.size > maxFileBytes) {
						skipped.push({ path, reason: `Larger than ${maxFileBytes} bytes.` })
					} else {
						listed.push({ path, sha256: hashed.sha256, size: hashed.size })
					}
					continue
				}
				const bytes = await (
					files.inspect?.(path, maxFileBytes) ?? files.read(path, maxFileBytes + 1)
				).catch((error: unknown) => {
					if (changedDuringCapture(error)) {
						return null
					}
					throw error
				})
				if (bytes === null) {
					skipped.push({ path, reason: "Changed while it was being read." })
				} else if (bytes === "too_large" || bytes.byteLength > maxFileBytes) {
					skipped.push({ path, reason: `Larger than ${maxFileBytes} bytes.` })
				} else {
					listed.push({ path, sha256: await sha256Hex(bytes), size: bytes.byteLength })
				}
			}
			if (skipped.length > MAX_OUTPUT_FILES) {
				return refused(`${skipped.length} outputs could not be saved.`)
			}
			return { ok: true, files: listed, skipped }
		},

		read: async (wanted: ReadonlyArray<OutputRead>): Promise<ReadonlyArray<OutputBytes>> => {
			const outside = wanted.find(({ path }) => !isArtifactPath(path))
			if (outside !== undefined) {
				throw new Error(`${JSON.stringify(outside.path)} is not a path in the outputs directory.`)
			}
			let requestedBytes = 0
			for (const entry of wanted) {
				const { size, offset, length } = entry
				if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) {
					throw new Error("Output read exceeds the capture limits.")
				}
				if (offset !== undefined || length !== undefined) {
					const start = offset ?? 0
					const span = length ?? size - start
					if (
						!Number.isSafeInteger(start) ||
						start < 0 ||
						!Number.isSafeInteger(span) ||
						span < 0 ||
						start + span > size
					) {
						throw new Error("Output read exceeds the capture limits.")
					}
					requestedBytes += span
				} else {
					requestedBytes += size
				}
			}
			if (wanted.length > MAX_OUTPUT_FILES || requestedBytes > MAX_OUTPUT_READ_BATCH_BYTES) {
				throw new Error("Output read exceeds the capture limits.")
			}
			const read: Array<OutputBytes> = []
			for (const { path, size, offset, length } of wanted) {
				if (offset !== undefined || length !== undefined) {
					const start = offset ?? 0
					const span = length ?? size - start
					const bytes = await (
						files.readRange !== undefined
							? files.readRange(path, start, span)
							: files
									.read(path, size + 1)
									.then((all) =>
										all.byteLength === size ? all.subarray(start, start + span) : null,
									)
					).catch((error: unknown) => {
						if (changedDuringCapture(error)) {
							return null
						}
						throw error
					})
					if (bytes !== null && bytes.byteLength === span) {
						read.push({ path, bytes })
					}
					continue
				}
				const bytes = await files.read(path, size + 1).catch((error: unknown) => {
					if (changedDuringCapture(error)) {
						return null
					}
					throw error
				})
				if (bytes !== null && bytes.byteLength === size) {
					read.push({ path, bytes })
				}
			}
			return read
		},
	}
}
