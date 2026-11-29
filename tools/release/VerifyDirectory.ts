import { spawnSync } from "node:child_process"
import { lstatSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const evidencePathError = (path: string) =>
	new Error(
		"Unsafe verification output path " +
			path +
			". Choose an ignored directory such as .checkfu/verification, or a directory outside the checkout.",
	)

const realDirectory = (path: string, unsafe = evidencePathError): string => {
	const entry = lstatSync(path, { throwIfNoEntry: false })
	if (entry !== undefined) {
		const directory = realpathSync(path)
		if (!statSync(directory).isDirectory()) {
			throw unsafe(path)
		}
		return directory
	}
	return join(realDirectory(dirname(path), unsafe), basename(path))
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

export const prepareEvidenceDirectory = (
	repoRoot: string,
	path: string,
	outputNames: ReadonlyArray<string>,
	githubSummary?: string,
): string => {
	const directory = validateOutputDirectory(repoRoot, path, outputNames)
	if (githubSummary !== undefined) {
		const absolute = resolve(githubSummary)
		validateOutput(
			realpathSync(repoRoot),
			join(realDirectory(dirname(absolute)), basename(absolute)),
		)
	}
	return directory
}
