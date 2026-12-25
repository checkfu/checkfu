import type { Workspace } from "@cloudflare/computer"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { sha256Hex } from "../Sha256Hex.ts"
import { throwIfCallStopped } from "./CallSignal.ts"
import { bytesOf } from "./LocalWorkspaceSave.ts"

/** The sha256 the caller last read the file with, or null when it expects no file there. */
const ExpectedSha256 = Schema.optionalKey(Schema.NullOr(Schema.String))

/** One change a caller of the API makes to a file of a workspace. */
export const WorkspaceEdit = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("write"),
		path: Schema.String,
		content: Schema.Uint8Array,
		expectedSha256: ExpectedSha256,
	}),
	Schema.Struct({
		type: Schema.Literal("delete"),
		path: Schema.String,
		expectedSha256: ExpectedSha256,
	}),
	Schema.Struct({
		type: Schema.Literal("move"),
		path: Schema.String,
		to: Schema.String,
		expectedSha256: ExpectedSha256,
	}),
])
export type WorkspaceEdit = typeof WorkspaceEdit.Type

/** The message of the commit that saves an edit. */
export const editMessage = (edit: WorkspaceEdit): string => {
	switch (edit.type) {
		case "write":
			return `Wrote ${edit.path}`
		case "delete":
			return `Deleted ${edit.path}`
		case "move":
			return `Moved ${edit.path} to ${edit.to}`
	}
}

export interface PathKinds {
	readonly lstat: (
		path: string,
	) => Promise<{ readonly isDirectory: boolean; readonly isSymbolicLink: boolean }>
}

const absentAsUndefined = (error: unknown): undefined => {
	if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
		return undefined
	}
	throw error
}

type WritableFiles = Pick<Workspace["fs"], "mkdir" | "writeFile">

/**
 * Why a file cannot be written at `path`: the path is a directory, lies under a file, or passes
 * through a symbolic link, which could lead out of the workspace and is saved as the link alone.
 */
export const writePathRefusal = async (
	fs: PathKinds,
	path: string,
): Promise<string | undefined> => {
	const parts = path.split("/")
	for (let end = 2; end <= parts.length; end += 1) {
		const at = parts.slice(0, end).join("/")
		const found = await fs.lstat(at).catch(absentAsUndefined)
		if (found === undefined) {
			return undefined
		}
		if (end > 2 && found.isSymbolicLink) {
			return `${at} is a symbolic link, so nothing can be written through it.`
		}
		if (end === parts.length && found.isDirectory) {
			return `${at} is a directory, so a file cannot be written over it.`
		}
		if (end < parts.length && !found.isDirectory) {
			return `${at} is a file, so nothing can be written under it.`
		}
	}
	return undefined
}

const REFUSED_WRITE_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS"])

/** Why the machine refused to write `path`, when the error is a refusal that a retry cannot change. */
export const machineWriteRefusal = (error: unknown, path: string): string | undefined =>
	Predicate.hasProperty(error, "code") &&
	typeof error.code === "string" &&
	REFUSED_WRITE_CODES.has(error.code)
		? `${path} cannot be written: the machine refused it (${error.code}).`
		: undefined

export const writeFileIn = async (
	fs: WritableFiles,
	path: string,
	content: string | Uint8Array,
): Promise<void> => {
	throwIfCallStopped()
	await fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true })
	throwIfCallStopped()
	await fs.writeFile(path, content)
}

/** Why an edit cannot be made of the files as they are now, or undefined when it can. */
export const editRefusal = async (
	files: PathKinds & { readonly fs: Pick<Workspace["fs"], "readFile"> },
	edit: WorkspaceEdit,
): Promise<string | undefined> => {
	const refused = await writePathRefusal(files, edit.path)
	if (refused !== undefined) {
		return refused
	}
	if (edit.expectedSha256 !== undefined) {
		const body = await files.fs.readFile(edit.path).catch(absentAsUndefined)
		const found = body === undefined ? null : await sha256Hex(await bytesOf(body))
		if (found !== edit.expectedSha256) {
			return found === null
				? `${edit.path} does not exist, so it is not the file you last read.`
				: `${edit.path} has changed: its sha256 is ${found}.`
		}
	}
	if (
		edit.type !== "write" &&
		(await files.lstat(edit.path).catch(absentAsUndefined)) === undefined
	) {
		return `${edit.path} does not exist.`
	}
	return edit.type !== "move"
		? undefined
		: ((await writePathRefusal(files, edit.to)) ??
				((await files.lstat(edit.to).catch(absentAsUndefined)) === undefined
					? undefined
					: `${edit.to} already exists. Delete it first to move a file there.`))
}

export const applyEdit = async (
	fs: Pick<Workspace["fs"], "mkdir" | "writeFile" | "rm" | "rename">,
	edit: WorkspaceEdit,
): Promise<void> => {
	if (edit.type === "write") {
		return writeFileIn(fs, edit.path, edit.content)
	}
	throwIfCallStopped()
	if (edit.type === "delete") {
		return fs.rm(edit.path)
	}
	await fs.mkdir(edit.to.slice(0, edit.to.lastIndexOf("/")), { recursive: true })
	throwIfCallStopped()
	await fs.rename(edit.path, edit.to)
}
