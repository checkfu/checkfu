import { SESSION_OUTPUTS_PATH } from "@checkfu/cloudflare-harnesses/workspace"
export { SESSION_OUTPUTS_PATH } from "@checkfu/cloudflare-harnesses/workspace"
import { MAX_ARTIFACT_PATH_LENGTH } from "@checkfu/sdk/Limits"
import type { Workspace } from "@cloudflare/computer"
import * as Predicate from "effect/Predicate"
import * as Hex from "effect/encoding/Hex"
import * as Schema from "effect/Schema"
import { ArtifactPath } from "../Artifacts/ArtifactFiles.ts"
import { MAX_OUTPUT_FILES } from "@checkfu/domain/Outputs/OutputsTypes"

import { NonNegativeInt } from "@checkfu/sdk/Schemas"

export { MAX_OUTPUT_FILES }

export const OutputRead = Schema.Struct({ path: Schema.String, size: NonNegativeInt })
export type OutputRead = typeof OutputRead.Type

export const OutputFile = OutputRead.mapFields((fields) => ({ ...fields, sha256: Schema.String }))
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

export const MAX_OUTPUT_FILE_BYTES = 1024 * 1024
export const MAX_OUTPUT_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_OUTPUT_ENTRIES = 8 * MAX_OUTPUT_FILES

export const OutputEntry = Schema.Struct({
	path: Schema.String,
	type: Schema.String,
	size: NonNegativeInt,
})

export interface OutputFiles {
	readonly list: (limit: number) => Promise<ReadonlyArray<typeof OutputEntry.Type>>
	/** Read at most this many bytes from a regular file, relative to the output directory. */
	readonly read: (path: string, limit: number) => Promise<Uint8Array<ArrayBuffer>>
	readonly inspect?: (path: string, limit: number) => Promise<Uint8Array<ArrayBuffer> | "too_large">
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

export const makeSessionOutputs = (files: {
	readonly list: (
		limit: number,
	) => Promise<ReadonlyArray<Pick<typeof OutputEntry.Type, "path" | "type">>>
	readonly read: OutputFiles["read"]
	readonly inspect?: OutputFiles["inspect"]
}) => ({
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
		if (entries.length > MAX_OUTPUT_ENTRIES) {
			return refused(`More than ${MAX_OUTPUT_ENTRIES} files and directories.`)
		}
		const skipped: Array<OutputSkipped> = []
		const paths: Array<string> = []
		for (const entry of entries) {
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
		if (paths.length > MAX_OUTPUT_FILES) {
			return refused(`${paths.length} files; the limit is ${MAX_OUTPUT_FILES}.`)
		}

		const listed: Array<OutputFile> = []
		let remaining = MAX_OUTPUT_TOTAL_BYTES
		for (const path of paths.toSorted()) {
			const limit = Math.min(MAX_OUTPUT_FILE_BYTES, remaining)
			const bytes = await (files.inspect?.(path, limit) ?? files.read(path, limit + 1)).catch(
				(error: unknown) => {
					if (changedDuringCapture(error)) {
						return null
					}
					throw error
				},
			)
			if (bytes === null) {
				skipped.push({ path, reason: "Changed while it was being read." })
			} else if (bytes === "too_large" || bytes.byteLength > limit) {
				skipped.push({
					path,
					reason:
						remaining < MAX_OUTPUT_FILE_BYTES
							? `The outputs total more than ${MAX_OUTPUT_TOTAL_BYTES} bytes.`
							: `Larger than ${MAX_OUTPUT_FILE_BYTES} bytes.`,
				})
			} else {
				remaining -= bytes.byteLength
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
		if (
			wanted.length > MAX_OUTPUT_FILES ||
			wanted.some(
				({ size }) => !Number.isSafeInteger(size) || size < 0 || size > MAX_OUTPUT_FILE_BYTES,
			) ||
			wanted.reduce((total, { size }) => total + size, 0) > MAX_OUTPUT_TOTAL_BYTES
		) {
			throw new Error("Output read exceeds the capture limits.")
		}
		const read: Array<OutputBytes> = []
		for (const { path, size } of wanted) {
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
})
