import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseSync, Visitor } from "oxc-parser"
import { REPO_ROOT } from "./CheckDirectives.ts"
import { git, pathsFrom, trackedFiles } from "./NamedFiles.ts"

interface Lane {
	readonly name: string
	readonly files: ReadonlyArray<string>
	readonly machineImages: "true" | "false"
}

/** The workerd tests that a pull request runs. Each lane is one CI job and runs its files in turn. */
const LANES: ReadonlyArray<Lane> = [
	{ name: "pi-and-bundle", files: ["PiSession.workerd.ts"], machineImages: "true" },
	{
		name: "short",
		files: ["TurnBudget.workerd.ts", "ContainerStorageProxy.workerd.ts", "PromptCache.workerd.ts"],
		machineImages: "false",
	},
	{
		name: "scripted-recovery-spend",
		files: ["ScriptedRecoverySpend.workerd.ts"],
		machineImages: "false",
	},
	{ name: "outbox-crash", files: ["OutboxCrash.workerd.ts"], machineImages: "false" },
]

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
	["tools/bench/"],
]

/** A test file. A lane runs for a change in one only when it loads that very file. */
const TEST_FILE = /\.(?:test|workerd)\.tsx?$/u

/** A change here can alter what the Dashboard's browser journeys see. */
const DASHBOARD = ["apps/app/", "packages/ui/", "tools/release/Journeys.ts"]

export const changesDashboard = (changed: ReadonlyArray<string>) =>
	changed.some((file) => DASHBOARD.some((path) => file.startsWith(path)))

const FULL_STACK = "alchemy.run.ts"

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
		names: pathsFrom(file, strings, (path) => trackedFiles.has(path)),
		startsFixturesOnly:
			starts.length > 0 &&
			starts.every(({ start, end }) => fixtures.some((at) => at > start && at < end)),
	}
	scans.set(file, result)
	return result
}

const loads = new Map<string, ReadonlySet<string>>()

/** Every file of the repository that a lane reaches. */
const loadedBy = (testFile: string): ReadonlySet<string> => {
	const known = loads.get(testFile)
	if (known !== undefined) {
		return known
	}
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
	loads.set(testFile, loaded)
	return loaded
}

const reaches = (changed: string, testFile: string) => {
	if (TEST_FILE.test(changed)) {
		return loadedBy(testFile).has(changed)
	}
	const part = PARTS.find((paths) => paths.some((path) => changed.startsWith(path)))
	return (
		part === undefined ||
		[...loadedBy(testFile)].some((name) => part.some((path) => name.startsWith(path)))
	)
}

/** The lanes with a file that the change reaches, each with only those files. */
export const lanesFor = (changed: ReadonlyArray<string>): ReadonlyArray<Lane> =>
	changed.length === 0
		? LANES
		: LANES.flatMap((lane) => {
				const files = lane.files.filter((file) => changed.some((path) => reaches(path, file)))
				return files.length === 0 ? [] : [{ ...lane, files }]
			})

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const changed = git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD")
	const lanes = lanesFor(changed).map((lane) => ({ ...lane, files: lane.files.join(" ") }))
	process.stdout.write(`lanes=${JSON.stringify(lanes)}\ndashboard=${changesDashboard(changed)}\n`)
}
