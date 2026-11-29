import { spawnSync } from "node:child_process"
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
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

const absolutePath = (path: string): string =>
	isAbsolute(path) ? path : process.cwd() + sep + path

const outputPath = (path: string): string => {
	const file = basename(path)
	if (file === "." || file === ".." || path.endsWith(sep) || (sep === "\\" && path.endsWith("/"))) {
		throw evidencePathError(path)
	}
	const absolute = absolutePath(path)
	return join(realDirectory(dirname(absolute)), file)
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

const alternateCase = (name: string) =>
	name.replace(/[a-z]/iu, (letter) =>
		letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase(),
	)

const caseInsensitiveAt = (path: string): boolean => {
	let device: bigint | undefined
	for (let directory = dirname(path); ; directory = dirname(directory)) {
		const entry = fileStat(directory)
		if (entry?.isDirectory() === true) {
			if (device !== undefined && entry.dev !== device) {
				// A parent on another filesystem cannot establish distinct names on this one.
				return true
			}
			device = entry.dev
			const probe = readdirSync(directory).find((name) => name !== alternateCase(name))
			if (probe !== undefined) {
				return sameFile(
					lstatSync(join(directory, probe), { bigint: true, throwIfNoEntry: false }),
					lstatSync(join(directory, alternateCase(probe)), { bigint: true, throwIfNoEntry: false }),
				)
			}
		}
		if (directory === dirname(directory)) {
			return true
		}
	}
}

const within = (directory: string, path: string): boolean => {
	const inside = relative(directory, path)
	return !isAbsolute(inside) && inside !== ".." && !inside.startsWith(".." + sep)
}

const escape = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)

const caselessWithin = (directory: string, path: string): boolean => {
	const normalized = directory.normalize("NFC")
	const prefix = normalized.endsWith(sep) ? normalized : normalized + sep
	const exact = escape(normalized)
	const ancestor = escape(prefix)
	return new RegExp(`^(?:${exact}$|${ancestor})`, "iu").test(path.normalize("NFC"))
}

const contains = (left: string, right: string): boolean =>
	within(left, right) || (caselessWithin(left, right) && caseInsensitiveAt(right))

const pathsOverlap = (left: string, right: string): boolean =>
	contains(left, right) || contains(right, left) || sameFile(fileStat(left), fileStat(right))

export const prepareEvidenceDirectory = (
	repoRoot: string,
	path: string,
	outputNames: ReadonlyArray<string>,
	summaryPath?: string,
	inputs: ReadonlyArray<string> = [],
) => {
	const root = realpathSync(repoRoot)
	const directory = realDirectory(absolutePath(path))
	const outputs = outputNames.map((name) => join(directory, name))
	const githubSummary = summaryPath === undefined ? undefined : outputPath(summaryPath)
	if (githubSummary !== undefined) {
		if (contains(githubSummary, directory)) {
			throw new Error(
				`Verification summary ${githubSummary} overlaps output directory ${directory}. Select distinct output paths.`,
			)
		}
		outputs.push(githubSummary)
	}
	const sources = inputs.map((input) => ({ input, path: realpathSync.native(input) }))
	for (const [index, output] of outputs.entries()) {
		const source = sources.find(({ path }) => pathsOverlap(path, output))
		if (source !== undefined) {
			throw new Error(
				`Verification input ${source.input} overlaps output ${output}. Select a different output directory or summary path.`,
			)
		}
		const previous = outputs.slice(0, index).find((path) => pathsOverlap(path, output))
		if (previous !== undefined) {
			throw new Error(
				`Verification output ${output} overlaps output ${previous}. Select distinct output paths.`,
			)
		}
		validateOutput(root, output)
	}
	return { directory, githubSummary }
}
