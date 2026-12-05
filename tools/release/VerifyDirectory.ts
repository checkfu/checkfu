import { spawnSync } from "node:child_process"
import { lstatSync, realpathSync, statSync } from "node:fs"
import { open, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const evidencePathError = (path: string) =>
	new Error(
		"Unsafe verification output path " +
			path +
			". Choose an ignored directory such as .checkfu/verification, or a directory outside the checkout.",
	)

const realDirectory = (path: string, unsafe = evidencePathError): string => {
	const parent = dirname(path)
	if (parent === path) {
		return realpathSync.native(path)
	}
	const directory = realDirectory(parent, unsafe)
	const component = basename(path)
	if (component === ".." && !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
		throw unsafe(path)
	}
	const candidate = join(directory, component)
	const entry = lstatSync(candidate, { throwIfNoEntry: false })
	if (entry === undefined) {
		return candidate
	}
	const physical = realpathSync.native(candidate)
	if (!statSync(physical).isDirectory()) {
		throw unsafe(path)
	}
	return physical
}

const git = (root: string, args: ReadonlyArray<string>) => {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
	if (result.error !== undefined) {
		throw result.error
	}
	return result
}

const validateOutput = (root: string, path: string, unsafe = evidencePathError) => {
	const entry = lstatSync(path, { throwIfNoEntry: false })
	if (entry !== undefined && (!entry.isFile() || entry.nlink !== 1)) {
		throw unsafe(path)
	}
	const file = relative(root, entry === undefined ? path : realpathSync.native(path))
	if (isAbsolute(file) || file === ".." || file.startsWith(".." + sep)) {
		return
	}
	const tracked = git(root, ["--literal-pathspecs", "ls-files", "--cached", "--", file])
	if (tracked.status !== 0 || tracked.stdout !== "") {
		throw unsafe(path)
	}
	if (git(root, ["check-ignore", "--quiet", "--", file]).status !== 0) {
		throw unsafe(path)
	}
}

export const validateOutputDirectory = (
	repoRoot: string,
	path: string,
	outputNames: ReadonlyArray<string>,
	unsafe = evidencePathError,
): string => {
	const root = realpathSync(repoRoot)
	const directory = realDirectory(resolve(path), unsafe)
	for (const output of outputNames) {
		validateOutput(root, join(directory, output), unsafe)
	}
	return directory
}

const fileStat = (path: string) => statSync(path, { throwIfNoEntry: false, bigint: true })
const sameFile = (left: ReturnType<typeof fileStat>, right: ReturnType<typeof fileStat>): boolean =>
	left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino

export const reserveOutput = async (path: string, occupied: (cause: unknown) => Error) => {
	const handle = await open(path, "wx", 0o600).catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			throw occupied(error)
		}
		throw error
	})
	try {
		const owner = await handle.stat({ bigint: true })
		const owns = () => sameFile(owner, lstatSync(path, { bigint: true, throwIfNoEntry: false }))
		return {
			owns,
			release: async () => {
				try {
					if (owns()) {
						await unlink(path)
					}
				} finally {
					await handle.close()
				}
			},
		}
	} catch (error) {
		await handle.close()
		throw error
	}
}
