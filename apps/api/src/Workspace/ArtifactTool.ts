import { ArtifactName, ArtifactPath, FileName } from "@checkfu/sdk/Schemas"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { sha256Hex } from "../Sha256Hex.ts"
import {
	isArtifactCaptureDirectory,
	MAX_TOOL_ARTIFACT_FILE_BYTES,
	MAX_TOOL_ARTIFACT_FILES,
	MAX_TOOL_ARTIFACT_TOTAL_BYTES,
} from "./SessionArtifactTool.ts"
import type {
	ArtifactCapturePath,
	CheckedSessionArtifactSource,
	CheckedSessionArtifactUpdate,
	SavedSessionArtifact,
	SavedSessionFile,
	SessionArtifactContent,
} from "./SessionArtifactTool.ts"
import type { OutputFiles } from "./SessionOutputs.ts"
import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

const MEBIBYTE = 1024 * 1024

const MAX_TOOL_ARTIFACT_ENTRIES = 8 * MAX_TOOL_ARTIFACT_FILES

export const ArtifactToolArguments = Schema.Struct({
	name: Schema.optionalKey(Schema.NullOr(ArtifactName)),
	directory: Schema.String.check(Schema.isMinLength(1)),
	made_from: Schema.optionalKey(Schema.NullOr(Schema.String)),
	save_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
	remove: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
})

const decodeArguments = Schema.decodeUnknownOption(ArtifactToolArguments)

const isArtifactPath = Schema.is(ArtifactPath)
const isFileName = Schema.is(FileName)

export interface ArtifactToolPorts {
	readonly capture: (directory: string) => Pick<OutputFiles, "list" | "read">
	readonly checkSource: (
		madeFrom: string,
		paths: ReadonlyArray<string>,
	) => Promise<CheckedSessionArtifactSource>
	readonly saveFile: (
		capturePath: ArtifactCapturePath,
		bytes: Uint8Array,
	) => Promise<SavedSessionFile>
	readonly saveArtifact: (
		name: string,
		entries: ReadonlyArray<{ readonly path: string; readonly file_id: string }>,
		madeFrom: string,
	) => Promise<SavedSessionArtifact>
	readonly checkUpdate: (
		saveTo: string,
		files: ReadonlyArray<SessionArtifactContent>,
		remove: ReadonlyArray<string>,
	) => Promise<CheckedSessionArtifactUpdate>
	readonly updateArtifact: (
		saveTo: string,
		entries: ReadonlyArray<{ readonly path: string; readonly file_id: string }>,
		remove: ReadonlyArray<string>,
	) => Promise<SavedSessionArtifact>
}

const told = (text: string, isError: boolean): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError,
})

const refused = (text: string) => told(text, true)

/** A repository's git data is never part of what it publishes, so a save leaves it out. */
const isGitData = (path: string) => path.split("/").includes(".git")

const normalizedPath = (path: string) =>
	`/${path
		.split("/")
		.filter((part) => part !== "" && part !== ".")
		.join("/")}`

const missingPath = (error: unknown) =>
	Predicate.hasProperty(error, "code") && (error.code === "ENOENT" || error.code === "ENOTDIR")

export const saveArtifact = async (
	args: unknown,
	ports: ArtifactToolPorts,
	signal?: AbortSignal,
): Promise<WorkspaceToolResult> => {
	const decoded = decodeArguments(args)
	if (decoded._tag === "None") {
		return refused("save_artifact needs a directory, and a name or save_to.")
	}
	const { directory: requested } = decoded.value
	const name = decoded.value.name ?? ""
	const source = decoded.value.made_from ?? ""
	const target = decoded.value.save_to ?? ""
	const remove = [...new Set(decoded.value.remove ?? [])]
	if (target === "" ? name === "" : name !== "" || source !== "") {
		return refused(
			"Give name to save an artifact of this session, or save_to alone to save a mounted artifact's next version.",
		)
	}
	if (target === "" && remove.length > 0) {
		return refused("remove takes files out of a mounted artifact, so it needs save_to.")
	}
	if (target !== "" && !target.startsWith("/")) {
		return refused(
			"save_to must be the mount path of an attached artifact, for example /mnt/artifacts/notes.",
		)
	}
	if (remove.length > MAX_TOOL_ARTIFACT_FILES || !remove.every(isArtifactPath)) {
		return refused(
			`remove takes up to ${MAX_TOOL_ARTIFACT_FILES} paths inside the artifact, for example notes/old.md.`,
		)
	}
	const saveTo = target === "" ? "" : normalizedPath(target)
	if (source !== "" && !source.startsWith("/")) {
		return refused(
			"made_from must be the mount path of an attached artifact, for example /mnt/artifacts/document.",
		)
	}
	const madeFrom = source === "" ? "" : normalizedPath(source)
	if (!requested.startsWith("/")) {
		return refused("directory must be an absolute path, for example /workspace/site.")
	}
	const directory = normalizedPath(requested)
	if (!isArtifactCaptureDirectory(directory)) {
		return refused("Choose a directory under /workspace or /mnt/session/outputs.")
	}
	signal?.throwIfAborted()
	const capture = ports.capture(directory)
	const found = await capture.list(MAX_TOOL_ARTIFACT_ENTRIES + 1).catch((error: unknown) => {
		if (missingPath(error)) {
			return null
		}
		throw error
	})
	signal?.throwIfAborted()
	if (found === null) {
		return refused(`${directory} is not a directory.`)
	}
	if (found.length > MAX_TOOL_ARTIFACT_ENTRIES) {
		return refused(`${directory} holds more than ${MAX_TOOL_ARTIFACT_ENTRIES} files and folders.`)
	}
	const paths: Array<string> = []
	const tooLarge = (path: string) =>
		refused(`${path} is larger than ${MAX_TOOL_ARTIFACT_FILE_BYTES / MEBIBYTE} MiB.`)
	const tooMuch = refused(
		`The files total more than ${MAX_TOOL_ARTIFACT_TOTAL_BYTES / MEBIBYTE} MiB.`,
	)
	let expected = 0
	let leftOutGit = false
	for (const { path, type, size } of found) {
		if (isGitData(path)) {
			leftOutGit = true
			continue
		}
		if (!isArtifactPath(path)) {
			return refused(`${JSON.stringify(path)} is not a path an artifact can hold. Rename it.`)
		}
		if (type === "dir") {
			continue
		}
		if (type !== "file") {
			return refused(`${path} is not a regular file. Remove it or save a different directory.`)
		}
		if (!isFileName(path.slice(path.lastIndexOf("/") + 1))) {
			return refused(`${JSON.stringify(path)} is not a path an artifact can hold. Rename it.`)
		}
		if (size > MAX_TOOL_ARTIFACT_FILE_BYTES) {
			return tooLarge(path)
		}
		expected += size
		if (expected > MAX_TOOL_ARTIFACT_TOTAL_BYTES) {
			return tooMuch
		}
		paths.push(path)
	}
	if (paths.length === 0 && madeFrom === "" && saveTo === "") {
		return refused(
			`${directory} holds no files${leftOutGit ? " besides .git, which is left out" : ""}.`,
		)
	}
	if (paths.length > MAX_TOOL_ARTIFACT_FILES) {
		return refused(
			`${paths.length} files; an artifact saved here holds at most ${MAX_TOOL_ARTIFACT_FILES}.`,
		)
	}
	const read = async (path: string, limit: number) => {
		signal?.throwIfAborted()
		const bytes = await capture.read(path, limit + 1).catch((error: unknown) => {
			if (missingPath(error)) {
				return null
			}
			throw error
		})
		signal?.throwIfAborted()
		return bytes
	}
	const orderedPaths = paths.toSorted()
	const both = remove.find((path) => paths.includes(path))
	if (both !== undefined) {
		return refused(`${both} is in both ${directory} and remove. Choose one.`)
	}
	if (madeFrom !== "" && orderedPaths.length > 0) {
		signal?.throwIfAborted()
		const source = await ports.checkSource(madeFrom, orderedPaths).catch(() => null)
		signal?.throwIfAborted()
		if (source === null) {
			return refused("Checking the source artifact failed; try again.")
		}
		if (!source.ok) {
			return refused(source.message)
		}
	}
	let toSave: ReadonlyArray<string> = orderedPaths
	let outdated: ReadonlyArray<string> = []
	if (saveTo !== "") {
		const files: Array<SessionArtifactContent> = []
		for (const path of orderedPaths) {
			const bytes = await read(path, MAX_TOOL_ARTIFACT_FILE_BYTES)
			if (bytes === null) {
				return refused(`${path} could not be read.`)
			}
			if (bytes.byteLength > MAX_TOOL_ARTIFACT_FILE_BYTES) {
				return tooLarge(path)
			}
			files.push({
				path,
				sha256: await sha256Hex(bytes),
				size: bytes.byteLength,
			})
		}
		signal?.throwIfAborted()
		const checked = await ports.checkUpdate(saveTo, files, remove).catch(() => null)
		signal?.throwIfAborted()
		if (checked === null) {
			return refused("Checking the mounted artifact failed; try again.")
		}
		if (!checked.ok) {
			return refused(checked.message)
		}
		toSave = checked.changed
		outdated = checked.outdated
	}
	const entries: Array<{ readonly path: string; readonly file_id: string }> = []
	let total = 0
	for (const path of toSave) {
		signal?.throwIfAborted()
		const bytes = await read(path, MAX_TOOL_ARTIFACT_FILE_BYTES)
		if (bytes === null) {
			return refused(`${path} could not be read.`)
		}
		if (bytes.byteLength > MAX_TOOL_ARTIFACT_FILE_BYTES) {
			return tooLarge(path)
		}
		total += bytes.byteLength
		if (total > MAX_TOOL_ARTIFACT_TOTAL_BYTES) {
			return tooMuch
		}
		const saved = await ports.saveFile({ directory, path }, bytes).catch(() => null)
		signal?.throwIfAborted()
		if (saved === null) {
			return refused(`Saving ${path} failed; try again.`)
		}
		if (!saved.ok) {
			return refused(saved.message)
		}
		entries.push({ path, file_id: saved.file_id })
	}
	signal?.throwIfAborted()
	const artifact = await (
		saveTo === ""
			? ports.saveArtifact(name, entries, madeFrom)
			: ports.updateArtifact(saveTo, entries, remove)
	).catch(() => null)
	if (artifact === null) {
		signal?.throwIfAborted()
		return refused("Saving the artifact failed; try again.")
	}
	if (!artifact.ok) {
		return refused(artifact.message)
	}
	const files = `${artifact.file_count} ${artifact.file_count === 1 ? "file" : "files"}${leftOutGit ? "; .git was left out" : ""}`
	const saved = saveTo === "" ? JSON.stringify(name) : saveTo
	return told(
		`${
			artifact.changed
				? `Saved ${saved} as artifact ${artifact.artifact_id}, version ${artifact.version}, with ${files}.`
				: `${saved} is unchanged: artifact ${artifact.artifact_id} is still at version ${artifact.version}, with ${files}.`
		}${saveTo === "" ? "" : ` That version is now mounted at ${saveTo}.`}${
			outdated.length === 0
				? ""
				: ` Another session replaced or removed these files after your copy was made, and its change was kept: ${outdated.join(", ")}. Read them at ${saveTo} before you change them.`
		}`,
		false,
	)
}
