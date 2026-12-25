import { mergeThreeWay } from "../Memory/ThreeWayMerge.ts"
import { SESSION_STATE_DIRECTORY, WORKING_DIRECTORY } from "../Workspace/WorkspacePolicy.ts"
import type { TreeEntry } from "./RepoStore.ts"

/** Why a merge left one path as the merging ref had it. */
type MergeConflictReason =
	/** Both sides changed the same lines. */
	| "changed_apart"
	/** Both sides changed a file that is not text, or is too large to merge. */
	| "not_text"
	/** The other side deleted a file this side changed. */
	| "deleted_there"
	/** This side deleted a file the other side changed. */
	| "deleted_here"
	/** One side has a file where the other has a folder. */
	| "in_the_way"

/** A path both sides changed. `incoming` is where the other side's version was written. */
export interface MergeConflict {
	readonly path: string
	readonly reason: MergeConflictReason
	readonly incoming?: string
}

const decoder = new TextDecoder("utf-8", { fatal: true })

/** The text of a file, or null when its bytes are missing or are not text. */
export const textOf = (bytes: Uint8Array | null): string | null => {
	if (bytes === null || bytes.includes(0)) {
		return null
	}
	try {
		return decoder.decode(bytes)
	} catch {
		return null
	}
}

/**
 * Whether a merge carries the changes of a path over. A repository's git data is left out, since an
 * index or a ref merged alone leaves the repository broken, and so are the session's own files.
 */
export const isMergedPath = (path: string): boolean =>
	`/${path}`.startsWith(`${WORKING_DIRECTORY}/`) &&
	!`/${path}`.startsWith(`${SESSION_STATE_DIRECTORY}/`) &&
	!path.split("/").includes(".git")

const sameFile = (a: TreeEntry | undefined, b: TreeEntry | undefined): boolean =>
	a?.sha256 === b?.sha256 && a?.mode === b?.mode

const foldersOf = (path: string): ReadonlyArray<string> => {
	const parts = path.split("/")
	return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"))
}

/** The side that changed a value, either when both agree, and undefined when they changed it apart. */
const changedSide = <A>(ours: A, theirs: A, base: A | undefined): A | undefined =>
	ours === theirs || theirs === base ? ours : ours === base ? theirs : undefined

/**
 * Merges what changed from `before` to `after` into `files`. A path only the other side changed
 * takes its version; a text both changed is merged by lines.
 */
export const mergeTrees = async (input: {
	readonly files: ReadonlyMap<string, TreeEntry>
	readonly before: ReadonlyMap<string, TreeEntry>
	readonly after: ReadonlyMap<string, TreeEntry>
	/** Ends the name of the file that holds the other side's version of a conflict. */
	readonly label: string
	readonly isDirectory: (entry: TreeEntry) => boolean
	readonly read: (entry: TreeEntry) => Promise<string | null>
	readonly write: (text: string) => Promise<Pick<TreeEntry, "sha256" | "size">>
}): Promise<{
	readonly files: ReadonlyMap<string, TreeEntry>
	readonly changed: ReadonlyArray<string>
	readonly conflicts: ReadonlyArray<MergeConflict>
}> => {
	const { before, after } = input
	const files = new Map(input.files)
	const changed: Array<string> = []
	const conflicts: Array<MergeConflict> = []
	const paths = [...new Set([...before.keys(), ...after.keys()])]
		.filter((path) => isMergedPath(path) && !sameFile(before.get(path), after.get(path)))
		.toSorted()

	// Deletions first, so a file can take the place of a folder the other side emptied.
	for (const path of paths) {
		const ours = files.get(path)
		if (after.has(path) || ours === undefined) {
			continue
		}
		if (sameFile(ours, before.get(path))) {
			files.delete(path)
			changed.push(path)
		} else {
			conflicts.push({ path, reason: "deleted_there" })
		}
	}

	const folders = new Set([...files.keys()].flatMap(foldersOf))
	const place = (path: string, entry: TreeEntry): boolean => {
		const parents = foldersOf(path)
		const blocked = parents.some((folder) => {
			const held = files.get(folder)
			return held !== undefined && !input.isDirectory(held)
		})
		if (blocked || folders.has(path)) {
			return false
		}
		files.set(path, { ...entry, path })
		for (const folder of parents) {
			folders.add(folder)
		}
		return true
	}
	const placeBeside = (theirs: TreeEntry, reason: "changed_apart" | "deleted_here"): void => {
		const beside = `${theirs.path}.${input.label}`
		const taken = (path: string): boolean => {
			const held = files.get(path)
			return folders.has(path) || after.has(path) || (held !== undefined && !sameFile(held, theirs))
		}
		let incoming = beside
		for (let copy = 2; taken(incoming); copy += 1) {
			incoming = `${beside}.${copy}`
		}
		conflicts.push(
			place(incoming, theirs)
				? { path: theirs.path, reason, incoming }
				: { path: theirs.path, reason: "in_the_way" },
		)
	}
	const mergeFile = async (
		base: TreeEntry | undefined,
		ours: TreeEntry,
		theirs: TreeEntry,
	): Promise<TreeEntry | "changed_apart" | "not_text"> => {
		const mode = changedSide(ours.mode, theirs.mode, base?.mode) ?? ours.mode
		const sha256 = changedSide(ours.sha256, theirs.sha256, base?.sha256)
		if (sha256 !== undefined) {
			return { ...(sha256 === ours.sha256 ? ours : theirs), mode }
		}
		const baseText = base === undefined ? "" : await input.read(base)
		const ourText = await input.read(ours)
		const theirText = await input.read(theirs)
		if (baseText === null || ourText === null || theirText === null) {
			return "not_text"
		}
		const merged = mergeThreeWay(baseText, ourText, theirText)
		return merged.type === "conflict"
			? "changed_apart"
			: { path: ours.path, mode, ...(await input.write(merged.text)) }
	}

	for (const path of paths) {
		const theirs = after.get(path)
		const ours = files.get(path)
		if (theirs === undefined || sameFile(ours, theirs)) {
			continue
		}
		const base = before.get(path)
		if (sameFile(ours, base)) {
			if (place(path, theirs)) {
				changed.push(path)
			} else {
				conflicts.push({ path, reason: "in_the_way" })
			}
			continue
		}
		if (ours === undefined) {
			placeBeside(theirs, "deleted_here")
			continue
		}
		if (input.isDirectory(ours)) {
			conflicts.push({ path, reason: "in_the_way" })
			continue
		}
		const merged = await mergeFile(base, ours, theirs)
		if (merged === "changed_apart") {
			placeBeside(theirs, merged)
		} else if (merged === "not_text") {
			conflicts.push({ path, reason: merged })
		} else {
			files.set(path, merged)
			changed.push(path)
		}
	}
	return { files, changed: changed.toSorted(), conflicts }
}
