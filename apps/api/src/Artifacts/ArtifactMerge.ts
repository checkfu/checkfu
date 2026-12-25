import type { ArtifactFile } from "@checkfu/sdk/Schemas"

/**
 * Puts one session's changes on top of the newest version. `base` is the version the session
 * started from, so a file only one side changed keeps that change, and a file both changed
 * differently is a conflict.
 */
export const mergeArtifactChanges = <
	File extends { readonly path: string; readonly sha256: string },
>(
	base: ReadonlyArray<ArtifactFile>,
	current: ReadonlyArray<ArtifactFile>,
	changes: { readonly files: ReadonlyArray<File>; readonly remove: ReadonlyArray<string> },
) => {
	const before = new Map<string, string>(base.map(({ path, sha256 }) => [path, sha256]))
	const now = new Map<string, string>(current.map(({ path, sha256 }) => [path, sha256]))
	const changed = changes.files.filter(
		({ path, sha256 }) => sha256 !== before.get(path) && sha256 !== now.get(path),
	)
	const removed = changes.remove.filter((path) => now.has(path))
	const replaced = new Set([...changed.map(({ path }) => path), ...removed])
	return {
		changed,
		kept: current.filter(({ path }) => !replaced.has(path)),
		conflicts: [...replaced].filter((path) => before.get(path) !== now.get(path)).toSorted(),
	}
}
