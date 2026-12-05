import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readlinkSync } from "node:fs"
import { join } from "node:path"
import { ignoredSdkInputs, isDirtyCheckout, releaseGit } from "./ReleaseSource.ts"

export interface Source {
	readonly commit: string
	readonly fingerprint: string
	readonly dirty: boolean
}

export const verifySource = (root: string): Source => {
	const git = (...args: ReadonlyArray<string>) => releaseGit(root, ...args)
	const effectiveFileMode = process.platform !== "win32"
	const modes = new Map<string, string>()
	for (const row of git("ls-files", "--stage", "-z").split("\0").filter(Boolean)) {
		const tab = row.indexOf("\t")
		if (tab < 0) {
			throw new Error("Git did not report an index mode for a tracked path.")
		}
		modes.set(row.slice(tab + 1), row.slice(0, 6))
	}
	const untracked = git("ls-files", "--others", "--exclude-standard", "-z")
		.split("\0")
		.filter(Boolean)
	const ignored = ignoredSdkInputs(root)
	const hash = createHash("sha256")
	let modeChanged = false
	for (const file of [...new Set([...modes.keys(), ...untracked, ...ignored])].sort()) {
		hash.update(file).update("\0")
		const path = join(root, file)
		const entry = lstatSync(path, { throwIfNoEntry: false })
		const link = entry?.isSymbolicLink() === true
		const kind = link ? "link" : entry === undefined ? "missing" : "file"
		const bytes = link
			? readlinkSync(path, { encoding: "buffer" })
			: entry === undefined
				? Buffer.alloc(0)
				: readFileSync(path)
		hash.update(kind).update("\0")
		if (entry?.isFile() === true) {
			const indexMode = modes.get(file)
			const executable = effectiveFileMode ? (entry.mode & 0o100) !== 0 : indexMode === "100755"
			const mode = executable ? "100755" : "100644"
			modeChanged ||= (indexMode === "100644" || indexMode === "100755") && indexMode !== mode
			hash.update(mode).update("\0")
		}
		hash.update(String(bytes.length)).update("\0").update(bytes)
	}
	return {
		commit: git("rev-parse", "HEAD").trim(),
		fingerprint: hash.digest("hex"),
		dirty: modeChanged || ignored.length > 0 || isDirtyCheckout(root),
	}
}
