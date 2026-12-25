import type { ArtifactFile } from "@checkfu/sdk/Schemas"

interface FileCopy {
	readonly path: string
	readonly sha256: string
}

const MAX_OLDER_COPIES = 1024
const copyKey = ({ path, sha256 }: FileCopy) => JSON.stringify([path, sha256])

/**
 * Puts one session's changes on top of the newest version. `base` is the version the session's mount
 * shows, so a file only one side changed keeps that change, and a file both changed differently is a
 * conflict. `older` holds the copies that other sessions replaced or removed while this session may
 * still have them in its directory: sending one again is not a change.
 */
export const mergeArtifactChanges = <File extends FileCopy>(
	{
		base,
		current,
		older,
	}: {
		readonly base: ReadonlyArray<ArtifactFile>
		readonly current: ReadonlyArray<ArtifactFile>
		readonly older: ReadonlyArray<FileCopy>
	},
	changes: { readonly files: ReadonlyArray<File>; readonly remove: ReadonlyArray<string> },
) => {
	const before = new Map<string, string>(base.map(({ path, sha256 }) => [path, sha256]))
	const now = new Map<string, string>(current.map(({ path, sha256 }) => [path, sha256]))
	const known = new Set([...base, ...older].map(copyKey))
	const sent = changes.files.filter(({ path, sha256 }) => sha256 !== now.get(path))
	const changed = sent.filter((file) => !known.has(copyKey(file)))
	const replaced = new Set([
		...changed.map(({ path }) => path),
		...changes.remove.filter((path) => now.has(path)),
	])
	const replacedElsewhere = [...older, ...base].filter(
		({ path, sha256 }) => !replaced.has(path) && sha256 !== now.get(path),
	)
	return {
		changed,
		kept: current.filter(({ path }) => !replaced.has(path)),
		conflicts: [...replaced].filter((path) => before.get(path) !== now.get(path)).toSorted(),
		/** Files the session sent that others have since replaced or removed; the newer state stands. */
		outdated: sent.filter((file) => known.has(copyKey(file))).map(({ path }) => path),
		older: [
			...new Map(
				replacedElsewhere.map(({ path, sha256 }) => [copyKey({ path, sha256 }), { path, sha256 }]),
			).values(),
		].slice(-MAX_OLDER_COPIES),
	}
}
