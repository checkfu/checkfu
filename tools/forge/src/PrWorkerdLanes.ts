import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { parseSync, Visitor } from "oxc-parser"
import { REPO_ROOT } from "./CheckDirectives.ts"

/** The workerd tests that a pull request runs, one CI job each. */
const LANES = [
	{ name: "pi-and-bundle", file: "PiSession.workerd.ts", machineImages: "true" },
	{ name: "turn-budget", file: "TurnBudget.workerd.ts", machineImages: "false" },
	{ name: "container-proxy", file: "ContainerStorageProxy.workerd.ts", machineImages: "false" },
	{
		name: "scripted-recovery-spend",
		file: "ScriptedRecoverySpend.workerd.ts",
		machineImages: "false",
	},
	{ name: "prompt-cache", file: "PromptCache.workerd.ts", machineImages: "false" },
	{ name: "outbox-crash", file: "OutboxCrash.workerd.ts", machineImages: "false" },
] as const

/**
 * Parts of the repository that a lane can do without. A lane runs for a change in one of them only
 * when it loads a file from it; a change anywhere else runs every lane.
 */
const PARTS: ReadonlyArray<ReadonlyArray<string>> = [
	["apps/app/", "packages/ui/"],
	["apps/cli/src/"],
	["apps/docs/"],
	["packages/sdk-python/"],
	["release-notes/"],
]

const FULL_STACK = "alchemy.run.ts"
const git = (...args: ReadonlyArray<string>): ReadonlyArray<string> =>
	execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" })
		.split("\0")
		.filter((file) => file !== "")
const tracked = new Set(git("ls-files", "-z"))

const packageFile = (from: string, value: string): string => {
	try {
		return createRequire(resolve(REPO_ROOT, from)).resolve(value)
	} catch {
		// Service tags also begin with the package scope.
		return ""
	}
}

const named = (from: string, value: string): ReadonlyArray<string> => {
	const path = value.startsWith("@checkfu/")
		? packageFile(from, value)
		: resolve(REPO_ROOT, value.startsWith(".") ? dirname(from) : "", value)
	const file = relative(REPO_ROOT, path)
	return tracked.has(file) ? [file] : []
}

interface Scan {
	readonly names: ReadonlyArray<string>
	readonly startsFixturesOnly: boolean
}
const scans = new Map<string, Scan>()

/** The files that the strings in one file name: imports, module URLs and paths from the root. */
const scan = (file: string): Scan => {
	const known = scans.get(file)
	if (known !== undefined) {
		return known
	}
	const strings = new Set<string>()
	const starts: Array<{ readonly start: number; readonly end: number }> = []
	const fixtures: Array<number> = []
	if (/\.[cm]?[jt]sx?$/u.test(file)) {
		new Visitor({
			Literal(node) {
				if (typeof node.value === "string") {
					strings.add(node.value)
				}
			},
			Property(node) {
				if (node.key.type === "Identifier" && node.key.name === "fixture") {
					fixtures.push(node.start)
				}
			},
			CallExpression(node) {
				if (node.callee.type === "Identifier" && node.callee.name === "startAlchemyDev") {
					starts.push(node)
				}
			},
		}).visit(parseSync(file, readFileSync(resolve(REPO_ROOT, file), "utf8")).program)
	}
	const result = {
		names: [...strings].flatMap((value) => named(file, value)),
		startsFixturesOnly:
			starts.length > 0 &&
			starts.every(({ start, end }) => fixtures.some((at) => at > start && at < end)),
	}
	scans.set(file, result)
	return result
}

/** Every file of the repository that a lane reaches. */
const loadedBy = (testFile: string): ReadonlySet<string> => {
	const entry = `apps/api/test/workerd/${testFile}`
	const loaded = new Set([entry])
	// Without a fixture, Alchemy starts the whole deployment, dashboard included.
	if (!scan(entry).startsFixturesOnly) {
		loaded.add(FULL_STACK)
	}
	for (const file of loaded) {
		for (const next of scan(file).names) {
			loaded.add(next)
		}
	}
	return loaded
}

export const lanesFor = (changed: ReadonlyArray<string>) => {
	const parts = new Set(
		changed.map((file) => PARTS.find((part) => part.some((path) => file.startsWith(path)))),
	)
	if (parts.size === 0 || parts.has(undefined)) {
		return LANES
	}
	return LANES.filter(({ file }) => {
		const loaded = [...loadedBy(file)]
		return [...parts].some((part) =>
			part?.some((path) => loaded.some((name) => name.startsWith(path))),
		)
	})
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const changed = git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD")
	process.stdout.write(`lanes=${JSON.stringify(lanesFor(changed))}\n`)
}
