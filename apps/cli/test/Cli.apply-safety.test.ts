import {
	CONFLICT_EXIT_CODE,
	NOT_FOUND_EXIT_CODE,
	RETRY_EXIT_CODE,
	USAGE_EXIT_CODE,
} from "../src/Errors.ts"
import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import { formatProjectLockfile, ProjectLockfile } from "@checkfu/authoring/lockfile"
import { ProjectFilesystem } from "../src/Project/Filesystem.ts"
import { withProjectLock } from "../src/Project/Lockfile.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions, CliRunResult } from "./helpers/CliHarness.ts"

const model = "fixture-model"
const cloud = "environments/cloud.yaml"
const reporter = "agents/reporter.yaml"

const agentSource = (name: string) => `name: ${name}\nmodel: ${model}\n`

interface Row {
	readonly file: string
	readonly action: string
	readonly id?: string
}

const rows = (result: CliRunResult) => {
	expect(result.stderr).toBe("")
	expect(result.exitCode, result.stderr).toBe(0)
	return JSON.parse(result.stdout) as ReadonlyArray<Row>
}

const idOf = (list: ReadonlyArray<Row>, file: string) => {
	const id = list.find((row) => row.file === `./${file}`)?.id
	if (id === undefined) {
		throw new Error(`No resource ID for ${file}.`)
	}
	return id
}

const fixture = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const root = yield* fs.makeTempDirectoryScoped()
	const file = (relative: string) => path.join(root, relative)
	const lockfile = file("checkfu-lock.json")
	const write = (relative: string, contents: string) =>
		fs
			.makeDirectory(path.dirname(file(relative)), { recursive: true })
			.pipe(Effect.andThen(fs.writeFileString(file(relative), contents)))
	const readLock = fs
		.readFileString(lockfile)
		.pipe(Effect.flatMap(Schema.decodeEffect(ProjectLockfile)))
	let modelAvailable = true
	const cli = yield* makeTestServer().pipe(
		Effect.provideService(IsSupportedAgentModel, (id) => modelAvailable && id === model),
	)
	const run = (args: ReadonlyArray<string>, options?: CliRunOptions) =>
		cli.run(args, {
			...options,
			fileSystem: ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)),
		})
	const apply = (
		paths: ReadonlyArray<string>,
		flags: ReadonlyArray<string> = ["--yes"],
		options?: CliRunOptions,
	) => run(["apply", "--lock-file", lockfile, ...flags, ...paths.map(file)], options)

	return {
		fs,
		file,
		write,
		readLock,
		run,
		apply,
		retireModel: () => {
			modelAvailable = false
		},
	}
})

type Fixture = Effect.Success<typeof fixture>
const testProject = <E, R>(body: (fixture: Fixture) => Effect.Effect<void, E, R>) =>
	Effect.scoped(
		fixture.pipe(
			Effect.flatMap(body),
			Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer)),
		),
	)

const standardProject = ({ write }: Fixture) =>
	Effect.gen(function* () {
		yield* write(cloud, "name: Cloud\n")
		yield* write(reporter, agentSource("Reporter"))
	})

it("checks tool-shaped Agent metadata and nested schema values for independent drift", () =>
	Effect.runPromise(
		testProject(({ apply, run, write }) =>
			Effect.gen(function* () {
				const tags = (source: string) => ({ type: "openapi_toolset", document: "reports", source })
				const source = (tag: string, nested: string, team = "support") =>
					JSON.stringify({
						name: "Reporter",
						model,
						metadata: { ...tags(tag), team },
						tools: [
							{
								type: "custom",
								name: "lookup_report",
								description: "Read a report.",
								input_schema: {
									type: "object",
									properties: { filters: { type: "object", default: tags(nested) } },
								},
							},
						],
					})
				yield* write(reporter, source("initial", "original"))
				const agentId = idOf(rows(yield* apply([reporter])), reporter)
				expect(rows(yield* apply([reporter], ["--dry-run"]))[0]?.action).toBe("unchanged")
				yield* write(reporter, source("local", "original"))
				expect(rows(yield* apply([reporter], ["--dry-run"]))[0]?.action).toBe("update")
				expect(rows(yield* apply([reporter]))[0]?.action).toBe("update")
				yield* write(reporter, source("local", "schema-edit"))
				expect(rows(yield* apply([reporter], ["--dry-run"]))[0]?.action).toBe("update")
				expect(rows(yield* apply([reporter]))[0]?.action).toBe("update")

				const remote = yield* run(["agents", "update", "--agent-id", agentId], {
					stdin: JSON.stringify({ version: 3, metadata: { source: "remote" } }),
				})
				expect(remote.exitCode, remote.stderr).toBe(0)
				const read = () => run(["agents", "retrieve", "--agent-id", agentId])
				expect(JSON.parse((yield* read()).stdout)).toMatchObject({
					version: 4,
					metadata: { ...tags("remote"), team: "support" },
				})
				yield* write(reporter, source("local", "schema-edit", "operations"))
				expect(rows(yield* apply([reporter], ["--dry-run"]))[0]).toMatchObject({
					action: "blocked",
					reason: expect.stringContaining("Remote configuration changed"),
				})
				const writes: Array<string> = []
				const refused = yield* apply([reporter], ["--yes"], {
					interceptFetch: (next, request) => {
						if (request.method !== "GET") {
							writes.push(request.method)
						}
						return next(request)
					},
				})
				expect(refused.exitCode).not.toBe(0)
				expect(refused.stderr).toContain("Remote configuration changed")
				expect(writes).toEqual([])
				expect(JSON.parse((yield* read()).stdout)).toMatchObject({
					version: 4,
					metadata: { ...tags("remote"), team: "support" },
				})
			}),
		),
	))

it.each([
	{ choice: "Cancel", exitCode: 0, message: "Cancelled. Nothing was applied." },
	{
		choice: "end of input",
		exitCode: USAGE_EXIT_CODE,
		message:
			"The confirmation prompt was interrupted. Nothing was applied. Use --yes to apply without a prompt.",
	},
])(
	"reports $choice at the apply confirmation without making writes",
	({ choice, exitCode, message }) =>
		Effect.runPromise(
			testProject(({ apply, file, fs, write }) =>
				Effect.gen(function* () {
					yield* write(reporter, agentSource("Reporter"))
					const writes: Array<string> = []
					const result = yield* apply([reporter], [], {
						stdinIsTerminal: true,
						stdoutIsTerminal: true,
						terminalInputs:
							choice === "Cancel"
								? [
										{
											input: Option.none(),
											key: { name: "return", ctrl: false, meta: false, shift: false },
										},
									]
								: [],
						interceptFetch: (next, request) => {
							if (request.method !== "GET") {
								writes.push(request.method)
							}
							return next(request)
						},
					})
					expect(result.exitCode, result.stderr).toBe(exitCode)
					expect(result.stderr).toContain(message)
					expect(writes).toEqual([])
					expect(yield* fs.exists(file("checkfu-lock.json"))).toBe(false)
				}),
			),
		),
)

it("prunes only tracked files under the selected directory or explicitly named", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, fs, file, run, readLock } = project
				yield* standardProject(project)
				const spare = "agents/spare.yaml"
				yield* write(spare, agentSource("Spare"))
				const created = rows(yield* apply(["."]))
				yield* fs.remove(file(spare))
				yield* fs.remove(file("environments"), { recursive: true })

				expect(rows(yield* apply(["agents"], ["--yes", "--prune"]))).toEqual([
					{ file: `./${reporter}`, action: "unchanged", id: idOf(created, reporter) },
					{ file: `./${spare}`, action: "archive", id: idOf(created, spare) },
				])
				const untouched = yield* run([
					"environments",
					"retrieve",
					"--environment-id",
					idOf(created, cloud),
				])
				expect(JSON.parse(untouched.stdout)).toMatchObject({ archived_at: null })
				expect(yield* readLock).toMatchObject({
					resources: {
						[`./${cloud}`]: { id: idOf(created, cloud) },
					},
				})
				expect(rows(yield* apply(["environments"], ["--yes", "--prune"]))).toEqual([
					{ file: `./${cloud}`, action: "archive", id: idOf(created, cloud) },
				])
			}),
		),
	))

it("uses tracked kinds on pathless and directory applies", () =>
	Effect.runPromise(
		testProject(({ apply, write }) =>
			Effect.gen(function* () {
				yield* write("a.yaml", `type: agent\n${agentSource("Reporter")}`)
				yield* write(cloud, "name: Cloud\n")
				const created = rows(yield* apply(["a.yaml", cloud]))
				expect(created.map(({ file }) => file)).toContain("./a.yaml")
				expect(rows(yield* apply([])).map((row) => row.action)).toEqual(["unchanged", "unchanged"])
				expect(rows(yield* apply(["."], ["--dry-run"]))).toContainEqual({
					file: "./a.yaml",
					action: "unchanged",
					id: idOf(created, "a.yaml"),
				})

				yield* write("a.yaml", "name: [broken")
				const malformed = yield* apply(["."], ["--dry-run"])
				expect(malformed.exitCode).toBe(USAGE_EXIT_CODE)
				expect(malformed.stderr).toContain("./a.yaml")
			}),
		),
	))

it.each([
	"x".repeat(239) + ".json",
	"x".repeat(240) + ".json",
	"é".repeat(83) + ".json",
	"x".repeat(250) + ".json",
])("saves a long custom project lock through apply at %s", (filename) =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				yield* standardProject(project)
				const lock = project.file(filename)
				const outcome = yield* project.run([
					"apply",
					"--yes",
					"--lock-file",
					lock,
					project.file(reporter),
				])
				expect(outcome.exitCode, outcome.stderr).toBe(0)
				const id = idOf(rows(outcome), reporter)
				const contents = yield* project.fs.readFileString(lock)
				const written = yield* Schema.decodeEffect(ProjectLockfile)(contents)
				expect(written.resources["./" + reporter]).toMatchObject({ id, kind: "agent" })
			}),
		),
	),
)

it("uses one exclusive mutex for a long project lock reached through a directory alias", () =>
	Effect.runPromise(
		testProject(({ fs, file }) =>
			Effect.gen(function* () {
				const path = yield* Path.Path
				const filename = "A".repeat(250) + ".json"
				const lock = file(filename)
				const physical = yield* fs.realPath(file("."))
				const aliasParent = yield* fs.makeTempDirectoryScoped()
				const alias = path.join(aliasParent, "project")
				yield* fs.writeFileString(lock, "project state")
				yield* fs.symlink(file("."), alias)
				const acquired = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				const holder = yield* Effect.forkScoped(
					withProjectLock(path.join(alias, filename), (lockedFile) =>
						Effect.promise(() => {
							expect(lockedFile).toBe(path.join(physical, filename))
							acquired.resolve()
							return release.promise
						}),
					),
				)
				try {
					yield* Effect.promise(() => acquired.promise)
					const otherRoot = yield* fs.makeTempDirectoryScoped()
					const contested = yield* Effect.result(
						withProjectLock(path.join(alias, filename), () => Effect.void),
					)
					expect(contested).toMatchObject({
						_tag: "Failure",
						failure: { message: expect.stringContaining("Another apply holds") },
					})
					if (yield* fs.exists(file(filename.toLowerCase()))) {
						const caseAlias = yield* Effect.result(
							withProjectLock(file(filename.toLowerCase()), () => Effect.void),
						)
						expect(caseAlias._tag).toBe("Failure")
					}
					yield* withProjectLock(file("B".repeat(250) + ".json"), () => Effect.void)
					expect(yield* fs.readFileString(lock)).toBe("project state")
					yield* withProjectLock(path.join(otherRoot, filename), () =>
						Effect.gen(function* () {
							yield* fs.remove(alias)
							yield* fs.symlink(otherRoot, alias)
							release.resolve()
							yield* Fiber.join(holder)
							const stillContested = yield* Effect.result(
								withProjectLock(path.join(alias, filename), () => Effect.void),
							)
							expect(stillContested._tag).toBe("Failure")
							expect(yield* fs.readDirectory(file(".checkfu-apply-locks"))).toEqual([])
						}),
					)
				} finally {
					release.resolve()
					yield* Fiber.join(holder)
				}
				yield* withProjectLock(path.join(alias, filename), () => Effect.void)
				expect(yield* fs.readDirectory(file(".checkfu-apply-locks"))).toEqual([])
			}),
		),
	))

it("rejects the reserved apply lock directory name without creating it", () =>
	Effect.runPromise(
		testProject(({ fs, file, run, write }) =>
			Effect.gen(function* () {
				yield* write(reporter, agentSource("Agent"))
				const lock = file(".checkfu-apply-locks")
				const result = yield* run(["apply", "--lock-file", lock, "--yes", file(reporter)])
				expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
				expect(result.stderr).toContain("reserved for project apply locks")
				expect(yield* fs.exists(lock)).toBe(false)
			}),
		),
	))

it("accepts a project-root alias while preserving the physical project's lock and resource identities", () =>
	Effect.runPromise(
		testProject(({ fs, file, write, run }) =>
			Effect.gen(function* () {
				const path = yield* Path.Path
				yield* write(reporter, agentSource("Aliased root"))
				const physical = yield* fs.realPath(file("."))
				const directory = yield* fs.makeTempDirectoryScoped()
				const alias = path.join(directory, "project")
				yield* fs.symlink(physical, alias)
				const lock = path.join(physical, "checkfu-lock.json")
				const result = yield* run([
					"apply",
					"--lock-file",
					lock,
					"--yes",
					path.join(alias, reporter),
				])
				expect(rows(result)).toMatchObject([{ file: `./${reporter}`, action: "create" }])
				const repeated = yield* run([
					"apply",
					"--lock-file",
					lock,
					"--dry-run",
					path.join(physical, reporter),
				])
				expect(rows(repeated)).toMatchObject([{ file: `./${reporter}`, action: "unchanged" }])
			}),
		),
	))

const lockHash = "0".repeat(64)
const lockedReporter = { kind: "agent", id: "agent_reporter", hash: lockHash } as const

it.each([
	{
		path: "./agents//reporter.yaml",
		entries: { resources: { "./agents//reporter.yaml": lockedReporter } },
	},
	{
		path: "./agents/reporter.yaml/",
		entries: {
			resources: {
				[`./${reporter}`]: lockedReporter,
				"./agents/reporter.yaml/": { ...lockedReporter, id: "agent_other" },
			},
		},
	},
	{
		path: ".//agents/reporter.yaml",
		entries: {
			pending_creates: {
				".//agents/reporter.yaml": { kind: "agent", key: "cli_original", hash: lockHash },
			},
		},
	},
] satisfies ReadonlyArray<{ path: string; entries: Partial<ProjectLockfile> }>)(
	"refuses the noncanonical lock path $path before accessing the API",
	({ path, entries }) =>
		Effect.runPromise(
			testProject((project) =>
				Effect.gen(function* () {
					const { apply, file, fs, write } = project
					yield* standardProject(project)
					const lockfile = "checkfu-lock.json"
					const contents = formatProjectLockfile({
						version: 1,
						base_url: "http://localhost:1337",
						resources: {},
						...entries,
					})
					yield* write(lockfile, contents)
					const requests: Array<string> = []
					for (const flag of ["--dry-run", "--yes"]) {
						const result = yield* apply(["."], [flag], {
							interceptFetch: (next, request) => {
								requests.push(request.method)
								return next(request)
							},
						})
						expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
						expect(result.stderr).toContain("invalid lockfile")
						expect(result.stderr).toContain(path)
						expect(requests).toEqual([])
						expect(yield* fs.readFileString(file(lockfile))).toBe(contents)
					}
				}),
			),
		),
)

it("rejects repeated JSON members before planning or pruning project ownership", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, file, fs, write } = project
				yield* standardProject(project)
				const lockfile = "checkfu-lock.json"
				const key = JSON.stringify(`./${reporter}`)
				const escaped = String.raw`".\u002f${reporter}"`
				const agent = (id: string) => JSON.stringify({ kind: "agent", id, hash: lockHash })
				const pending = (key: string) => JSON.stringify({ kind: "agent", key, hash: lockHash })
				const fields = [
					`"resources": {${key}: ${agent("agent_first")}, ${key}: ${agent("agent_second")}}`,
					`"resources": {${key}: ${agent("agent_second")}, ${escaped}: ${agent("agent_first")}}`,
					`"resources": {}, "pending_creates": {${key}: ${pending("first")}, ${key}: ${pending("second")}}`,
					`"resources": {${key}: ${agent("agent_first")}}, "resources": {${key}: ${agent("agent_second")}}`,
					`"resources": {${key}: {"kind":"agent","id":"agent_first","id":"agent_second","hash":"${lockHash}"}}`,
				]
				const requests: Array<string> = []
				const tryFlags = (properties: string, flags: Array<string>) =>
					Effect.gen(function* () {
						const contents = `{
  "version": 1,
  "base_url": "http://localhost:1337",
  ${properties}
}
`
						yield* write(lockfile, contents)
						const result = yield* apply(["."], flags, {
							interceptFetch: (next, request) => {
								requests.push(request.method)
								return next(request)
							},
						})
						expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
						expect(result.stderr).toContain(lockfile)
						expect(result.stderr).toMatch(/Duplicate object member at line 4, column \d+\./u)
						expect(requests).toEqual([])
						expect(yield* fs.readFileString(file(lockfile))).toBe(contents)
					})
				for (const properties of fields) {
					yield* tryFlags(properties, ["--dry-run"])
					yield* tryFlags(properties, ["--yes"])
				}
				yield* fs.remove(file(reporter))
				for (const properties of fields) {
					yield* tryFlags(properties, ["--yes", "--prune"])
				}
			}),
		),
	))

it("rejects malformed lock bytes before apply can prune a Unicode source", () =>
	Effect.runPromise(
		testProject(({ apply, file, fs, write }) =>
			Effect.gen(function* () {
				const unicode = "agents/café.yaml"
				const replacement = "agents/replacement-\uFFFD.yaml"
				yield* write(unicode, agentSource("Café"))
				yield* write(replacement, agentSource("Literal replacement character"))
				const created = rows(yield* apply(["."]))
				const unicodeId = idOf(created, unicode)
				const replacementId = idOf(created, replacement)
				const valid = rows(yield* apply(["."], ["--dry-run", "--prune"]))
				expect(valid).toContainEqual(
					expect.objectContaining({ id: unicodeId, file: "./" + unicode, action: "unchanged" }),
				)
				expect(valid).toContainEqual(
					expect.objectContaining({
						id: replacementId,
						file: "./" + replacement,
						action: "unchanged",
					}),
				)
				const lock = file("checkfu-lock.json")
				const utf8 = yield* fs.readFileString(lock)
				const corrupt = Buffer.from(utf8.replace("café", "caf\u0000"), "utf8")
				const invalidByte = corrupt.indexOf(0)
				expect(invalidByte).toBeGreaterThan(0)
				corrupt[invalidByte] = 0xe9
				yield* fs.writeFile(lock, corrupt)
				const requests: Array<string> = []
				for (const flags of [
					["--dry-run", "--prune"],
					["--yes", "--prune"],
					["--yes", "--prune", "--force"],
				]) {
					const result = yield* apply(["."], flags, {
						interceptFetch: (next, request) => {
							requests.push(request.method)
							return next(request)
						},
					})
					expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain(lock)
					expect(result.stderr).toContain("is not valid UTF-8")
					expect(requests).toEqual([])
					expect(Buffer.from(yield* fs.readFile(lock)).equals(corrupt)).toBe(true)
				}
				expect(yield* fs.readFileString(file(unicode))).toBe(agentSource("Café"))
			}),
		),
	))

it("keeps project locks strict JSON and accepts repeated field names in separate objects", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const state = {
				version: 1,
				base_url: "http://localhost:1337",
				resources: {
					[`./${reporter}`]: { kind: "agent", id: "agent_first", hash: lockHash },
					[`./${cloud}`]: { kind: "environment", id: "env_second", hash: lockHash },
				},
			} as const
			const valid = formatProjectLockfile(state)
			const decode = Schema.decodeEffect(ProjectLockfile)
			expect(yield* decode(valid)).toEqual(state)
			for (const malformed of [
				`// comment\n${valid}`,
				valid.slice(0, -2) + ",\n}\n",
				`{"unexpected":${"[".repeat(20_000)}null${"]".repeat(20_000)}}`,
			]) {
				expect((yield* Effect.result(decode(malformed)))._tag).toBe("Failure")
			}
		}),
	))

it("validates all settled lock owner kinds before planning, including prune and force", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, file, fs, write } = project
				yield* standardProject(project)
				const kinds = ["agent", "environment", "memory_store", "vault"] as const
				const ids = ["agent_good-1", "env_good-1", "memstore_good-1", "vlt_good-1"] as const
				const key = `./${reporter}`
				const lockfile = "checkfu-lock.json"
				for (const [expected, kind] of kinds.entries()) {
					for (const [actual, id] of ids.entries()) {
						const contents = JSON.stringify({
							version: 1,
							base_url: "http://localhost:1337",
							resources: { [key]: { kind, id, hash: lockHash } },
						})
						if (actual === expected) {
							const lock = yield* Schema.decodeEffect(ProjectLockfile)(contents)
							expect(lock.resources[key]).toMatchObject({
								kind,
								id,
							})
							continue
						}
						for (const flags of [
							["--dry-run", "--force"],
							["--yes", "--prune"],
						]) {
							yield* write(lockfile, contents)
							const requests: Array<string> = []
							const result = yield* apply(["."], flags, {
								interceptFetch: (next, request) => {
									requests.push(request.method)
									return next(request)
								},
							})
							expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
							expect(result.stderr).toContain("invalid lockfile")
							expect(result.stderr).toContain(key)
							expect(result.stderr).toContain(id)
							expect(requests).toEqual([])
							expect(yield* fs.readFileString(file(lockfile))).toBe(contents)
						}
					}
				}
			}),
		),
	))

it.each([
	["case", "Notes.yaml", "notes.yaml"],
	["Unicode", "Café.yaml", "Cafe\u0301.yaml"],
])("uses the on-disk spelling for %s aliases in paths", (_, name, alternate) =>
	Effect.runPromise(
		testProject(({ fs, file, write, apply, readLock }) =>
			Effect.gen(function* () {
				const original = `agents/${name}`
				const alias = `agents/${alternate}`
				yield* write(original, agentSource("Original"))
				const supportsAlias = yield* fs.exists(file(alias))
				if (supportsAlias) {
					const exact = yield* fs.lstat(file(original))
					const alternate = yield* fs.lstat(file(alias))
					expect(alternate.type).toBe("File")
					expect({ dev: alternate.dev, ino: alternate.ino }).toEqual({
						dev: exact.dev,
						ino: exact.ino,
					})
				} else {
					yield* write(alias, agentSource("Distinct"))
				}
				const entries = yield* fs.readDirectory(file("agents"))
				const storedName = supportsAlias ? entries[0] : name
				const stored = `agents/${storedName}`
				const selected = supportsAlias ? stored : alias
				const initial = rows(yield* apply(["agents"]))
				const id = idOf(initial, selected)
				expect(initial).toHaveLength(supportsAlias ? 1 : 2)
				if (!supportsAlias) {
					expect(idOf(initial, original)).not.toBe(id)
				}
				const preview = rows(yield* apply([alias], ["--dry-run"]))
				expect(preview).toEqual([
					expect.objectContaining({ file: `./${selected}`, action: "unchanged", id }),
				])

				expect(
					Object.keys((yield* readLock).resources)
						.filter((path) => path.startsWith("./agents/"))
						.sort(),
				).toEqual((supportsAlias ? [`./${stored}`] : [`./${stored}`, `./${alias}`]).sort())

				if (supportsAlias && stored !== alias) {
					const locked = yield* readLock
					const resources = { ...locked.resources }
					const original = resources[`./${stored}`]
					if (original === undefined) {
						throw new Error("The lock did not track the actual source spelling")
					}
					delete resources[`./${stored}`]
					resources[`./${alias}`] = original
					const oldSpelling = formatProjectLockfile({ ...locked, resources })
					const lockFile = file("checkfu-lock.json")
					yield* fs.writeFileString(lockFile, oldSpelling)
					yield* fs.link(file(stored), file("agents/Second.yaml"))
					const rejected = yield* apply([stored])
					expect(rejected.exitCode).toBe(USAGE_EXIT_CODE)
					expect(rejected.stderr).toContain(`the file is spelled ./${stored} on disk`)
					expect(yield* fs.readFileString(lockFile)).toBe(oldSpelling)
					if (yield* fs.exists(file("Agents"))) {
						const missing = formatProjectLockfile({
							...locked,
							resources: { "./Agents/Missing.yaml": original },
						})
						yield* fs.writeFileString(lockFile, missing)
						const preview = yield* apply(["agents"], ["--dry-run", "--prune"])
						expect(preview.exitCode).toBe(USAGE_EXIT_CODE)
						expect(preview.stderr).toContain("the file is spelled ./agents/Missing.yaml on disk")
						expect(yield* fs.readFileString(lockFile)).toBe(missing)
					}
				}
			}),
		),
	),
)

it("rejects explicit inputs beneath a symlinked directory", () =>
	Effect.runPromise(
		testProject(({ fs, file, apply }) =>
			Effect.gen(function* () {
				const outside = yield* fs.makeTempDirectoryScoped()
				const path = yield* Path.Path
				yield* fs.writeFileString(path.join(outside, "agent.yaml"), agentSource("Outside"))
				yield* fs.symlink(outside, file("linked"))
				const explicit = yield* apply(["linked/agent.yaml"], ["--dry-run"])
				expect(explicit.exitCode).toBe(USAGE_EXIT_CODE)
				expect(explicit.stderr).toContain("symbolic link")
				expect(yield* fs.exists(file("checkfu-lock.json"))).toBe(false)
			}),
		),
	))

it(
	"recovers a pending Agent only with the same normalized harness",
	() =>
		Effect.runPromise(
			testProject(({ apply, readLock, run, write }) =>
				Effect.gen(function* () {
					const source = agentSource("Reporter")
					const requests: Array<{ readonly key: string | null; readonly body: string }> = []
					const applyAgent = (lose: boolean, flags = ["--yes"]) =>
						apply([reporter], flags, {
							interceptFetch: async (next, request) => {
								if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/agents") {
									return next(request)
								}
								requests.push({
									key: request.headers.get("idempotency-key"),
									body: await request.clone().text(),
								})
								const response = await next(request)
								if (lose) {
									expect(response.ok).toBe(true)
									await response.arrayBuffer()
									throw new Error("The committed Agent response was lost.")
								}
								return response
							},
						})
					yield* write(reporter, source)
					expect((yield* applyAgent(true)).exitCode).toBe(RETRY_EXIT_CODE)
					expect(requests).toHaveLength(1)
					expect(JSON.parse(requests[0]?.body ?? "{}")).toMatchObject({ harness: "pi" })
					const pending = (yield* readLock).pending_creates
					expect(pending?.[`./${reporter}`]).toMatchObject({ key: requests[0]?.key })

					yield* write(reporter, source + "harness: deepseek\n")
					expect((yield* applyAgent(false, ["--yes", "--force"])).exitCode).toBe(USAGE_EXIT_CODE)
					expect((yield* readLock).pending_creates).toEqual(pending)
					expect(requests).toHaveLength(1)

					yield* write(reporter, source + "harness: pi\n")
					const id = idOf(rows(yield* applyAgent(false)), reporter)
					expect(requests).toEqual([requests[0], requests[0]])
					expect(yield* readLock).not.toHaveProperty("pending_creates")
					expect(rows(yield* applyAgent(false))).toMatchObject([{ action: "unchanged", id }])
					expect(requests).toHaveLength(2)
					const listed = yield* run(["agents", "list"])
					expect(listed.exitCode).toBe(0)
					expect(JSON.parse(listed.stdout)).toMatchObject({
						data: [expect.objectContaining({ id, harness: "pi", version: 1 })],
					})
				}),
			),
		),
	30_000,
)

it("keeps omitted networking and reviews explicit networking changes and Agent name patches", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, run, write, retireModel } = project
				yield* standardProject(project)
				const created = rows(yield* apply([reporter, cloud]))
				const envId = idOf(created, cloud)
				const config = {
					type: "cloud",
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: [],
					},
				}
				const changed = yield* run([
					"environments",
					"update",
					"--environment-id",
					envId,
					"--current-version",
					"1",
					"--config",
					JSON.stringify(config),
				])
				expect(changed.exitCode).toBe(0)
				expect(rows(yield* apply([cloud], ["--dry-run"]))[0]?.action).toBe("unchanged")
				yield* write(
					cloud,
					"name: Cloud\nconfig:\n  type: cloud\n  networking:\n    type: unrestricted\n",
				)
				expect(rows(yield* apply([cloud], ["--dry-run"]))[0]).toMatchObject({
					action: "blocked",
					changes: { config: { from: config, to: { networking: { type: "unrestricted" } } } },
				})
				expect(rows(yield* apply([cloud], ["--yes", "--force"]))[0]?.action).toBe("update")

				yield* Effect.sync(retireModel)
				yield* write(reporter, agentSource("Renamed"))
				expect(rows(yield* apply([reporter]))[0]).toMatchObject({
					action: "update",
					id: idOf(created, reporter),
					fields: ["name"],
				})
			}),
		),
	))

it("keeps the active owner when its path also has a pending create", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, fs, file, readLock } = project
				const source = "vaults/shared.yaml"
				const key = `./${source}`
				const lockPath = file("checkfu-lock.json")
				yield* write(source, "display_name: Shared vault\n")
				const id = idOf(rows(yield* apply([source])), source)
				const settled = yield* readLock
				expect(rows(yield* apply([source], ["--dry-run"]))).toEqual([
					expect.objectContaining({ file: key, action: "unchanged", id }),
				])

				yield* fs.writeFileString(lockPath, formatProjectLockfile({ ...settled, resources: {} }))
				const interrupted = yield* apply([source], ["--yes"], {
					interceptFetch: async (next, request) => {
						const reply = await next(request)
						if (request.method === "POST" && new URL(request.url).pathname === "/v1/vaults") {
							expect(reply.status).toBe(201)
							throw new Error("Create reply was lost")
						}
						return reply
					},
				})
				expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
				const pending = (yield* readLock).pending_creates?.[key]
				if (pending?.kind !== "vault") {
					throw new Error("The independent create did not leave a pending Vault entry")
				}
				expect(rows(yield* apply([source], ["--dry-run"]))).toEqual([
					expect.objectContaining({ file: key, action: "create" }),
				])
				const ambiguous = formatProjectLockfile({ ...settled, pending_creates: { [key]: pending } })
				yield* fs.writeFileString(lockPath, ambiguous)
				const mutations: Array<string> = []
				const interceptFetch: NonNullable<CliRunOptions["interceptFetch"]> = (next, request) => {
					if (request.method !== "GET") {
						mutations.push(request.method)
					}
					return next(request)
				}
				for (const force of [[], ["--force"]]) {
					expect(
						rows(yield* apply([source], ["--dry-run", ...force], { interceptFetch })),
					).toContainEqual(expect.objectContaining({ file: key, action: "blocked", id }))
					const result = yield* apply([source], ["--yes", ...force], { interceptFetch })
					expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain(`${key}: The active resource ${id}`)
					expect(result.stderr).toContain("Inspect the lock file history")
					expect(yield* fs.readFileString(lockPath)).toBe(ambiguous)
				}
				expect(mutations).toEqual([])
			}),
		),
	))

it("replays the same pending key after a forced replacement loses its reply", () =>
	Effect.runPromise(
		testProject(({ apply, write, run, readLock }) =>
			Effect.gen(function* () {
				const source = "vaults/replaced.yaml"
				const key = `./${source}`
				yield* write(source, "display_name: Vault to replace\n")
				const previous = idOf(rows(yield* apply([source])), source)
				const archived = yield* run(["vaults", "archive", "--vault-id", previous])
				expect(archived.exitCode, archived.stderr).toBe(0)
				const keys: Array<string | null> = []
				let replacement: string | undefined
				const interceptFetch: NonNullable<CliRunOptions["interceptFetch"]> = async (
					next,
					request,
				) => {
					const response = await next(request)
					if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/vaults") {
						return response
					}
					keys.push(request.headers.get("Idempotency-Key"))
					expect(response.status).toBe(201)
					const created = (await response.clone().json()) as { id: string }
					if (keys.length === 1) {
						replacement = created.id
						throw new Error("Replacement reply was lost")
					}
					expect(created.id).toBe(replacement)
					return response
				}
				const interrupted = yield* apply([source], ["--yes", "--force"], { interceptFetch })
				expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
				const pending = yield* readLock
				expect(pending.resources[key]?.id).toBe(previous)
				const pendingKey = pending.pending_creates?.[key]?.key
				expect(pendingKey).toBeTruthy()
				const replayed = idOf(rows(yield* apply([source], ["--yes"], { interceptFetch })), source)
				expect(replayed).toBe(replacement)
				expect(replayed).not.toBe(previous)
				expect(keys).toEqual([pendingKey, pendingKey])
				expect(yield* readLock).not.toHaveProperty("pending_creates")
			}),
		),
	))

it("keeps idempotency conflicts pending and records a successful create receipt despite later drift", () =>
	Effect.runPromise(
		testProject(({ apply, write, readLock }) =>
			Effect.gen(function* () {
				yield* write(reporter, agentSource("Reporter"))
				const conflict = yield* apply([reporter], ["--yes"], {
					interceptFetch: async () =>
						Response.json(
							{
								type: "error",
								error: {
									type: "conflict_error",
									code: "idempotency_key_reused",
									message: "The key has a conflicting request.",
								},
								request_id: "req_test",
							},
							{ status: 409 },
						),
				})
				expect(conflict.exitCode).toBe(CONFLICT_EXIT_CODE)
				expect(yield* readLock).toMatchObject({
					pending_creates: { [`./${reporter}`]: { kind: "agent" } },
				})

				const moved = yield* apply([reporter], ["--yes"], {
					interceptFetch: async (next, request) => {
						const response = await next(request)
						const body = (await response.json()) as { id: string; name: string }
						return Response.json({ ...body, name: "Another writer" }, { status: response.status })
					},
				})
				expect(moved.exitCode).toBe(USAGE_EXIT_CODE)
				expect(moved.stderr).toContain("differs from the confirmed create")
				const saved = yield* readLock
				expect(saved).not.toHaveProperty("pending_creates")
				expect(saved).toMatchObject({
					resources: { [`./${reporter}`]: { id: expect.stringMatching(/^agent_/) } },
				})
				expect(rows(yield* apply([reporter], ["--dry-run"]))[0]?.action).toBe("unchanged")
			}),
		),
	))

it.each([
	{ source: reporter, group: "agents", guard: { version: 1 }, patch: { version: 1 } },
	{ source: cloud, group: "environments", guard: { version: 1 }, patch: { version: 1 } },
])(
	"rejects an archive when $group change after the final read",
	({ source, group, guard, patch }) =>
		Effect.runPromise(
			testProject((project) =>
				Effect.gen(function* () {
					const { apply, fs, file, readLock } = project
					yield* standardProject(project)
					const id = idOf(rows(yield* apply([source])), source)
					const endpoint = `/v1/${group}/${id}`
					yield* fs.remove(file(source))
					const result = yield* apply([source], ["--yes", "--prune", "--force"], {
						interceptFetch: async (next, request) => {
							if (new URL(request.url).pathname !== `${endpoint}/archive`) {
								return next(request)
							}
							expect(Object.fromEntries(new URL(request.url).searchParams)).toEqual(
								Object.fromEntries(
									Object.entries(guard).map(([key, value]) => [key, String(value)]),
								),
							)
							const headers = new Headers(request.headers)
							headers.delete("content-length")
							headers.set("content-type", "application/json")
							const edited = await next(
								new Request(new URL(endpoint, request.url), {
									method: "POST",
									headers,
									body: JSON.stringify({ ...patch, name: "Concurrent edit" }),
								}),
							)
							expect(edited.status).toBe(200)
							const archived = await next(request)
							expect(archived.status).toBe(409)
							const live = await next(new Request(new URL(endpoint, request.url), { headers }))
							expect(await live.json()).toMatchObject({
								name: "Concurrent edit",
								archived_at: null,
							})
							return archived
						},
					})
					expect(result.exitCode, result.stderr).toBe(CONFLICT_EXIT_CODE)
					expect(yield* readLock).toMatchObject({ resources: { [`./${source}`]: { id } } })
				}),
			),
		),
)

it.each([
	{
		source: reporter,
		group: "agents",
		removalMethod: "POST",
		removalSuffix: "/archive",
		replayExitCode: USAGE_EXIT_CODE,
	},
	{
		source: cloud,
		group: "environments",
		removalMethod: "DELETE",
		removalSuffix: "",
		replayExitCode: NOT_FOUND_EXIT_CODE,
	},
])(
	"checks the live $group after a lost create response",
	({ source, group, removalMethod, removalSuffix, replayExitCode }) =>
		Effect.runPromise(
			testProject((project) =>
				Effect.gen(function* () {
					const { apply, readLock } = project
					yield* standardProject(project)
					let id: string | undefined
					const interrupted = yield* apply([source], ["--yes"], {
						interceptFetch: async (next, request) => {
							const created = await next(request)
							expect(created.status).toBe(201)
							id = ((await created.json()) as { id: string }).id
							const removed = await next(
								new Request(new URL(`/v1/${group}/${id}${removalSuffix}`, request.url), {
									method: removalMethod,
									headers: { authorization: request.headers.get("authorization") ?? "" },
								}),
							)
							expect(removed.ok).toBe(true)
							throw new Error("Connection lost after commit.")
						},
					})
					expect(id).toBeDefined()
					expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
					expect(yield* readLock).toHaveProperty("pending_creates")

					const methods: Array<string> = []
					const replayed = yield* apply([source], ["--yes"], {
						interceptFetch: async (next, request) => {
							methods.push(request.method)
							const response = await next(request)
							if (request.method === "POST") {
								expect(response.status).toBe(201)
							}
							return response
						},
					})
					expect(methods).toEqual(["POST", "GET"])
					expect(replayed.exitCode).toBe(replayExitCode)
					const saved = yield* readLock
					expect(saved).not.toHaveProperty("pending_creates")
					expect(saved).toMatchObject({ resources: { [`./${source}`]: { id } } })
				}),
			),
		),
)

it("clears a replayed create rejected before any agent was created", () =>
	Effect.runPromise(
		testProject(({ apply, write, readLock }) =>
			Effect.gen(function* () {
				yield* write(reporter, "name: Reporter\nmodel: unsupported-fixture\n")
				const interrupted = yield* apply([reporter], ["--yes"], {
					interceptFetch: () => Promise.reject(new Error("Connection lost before send.")),
				})
				expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
				expect(yield* readLock).toHaveProperty("pending_creates")

				const rejected = yield* apply([reporter])
				expect(rejected.exitCode).toBe(1)
				expect(rejected.stderr).toContain("Unsupported model")
				expect(yield* readLock).not.toHaveProperty("pending_creates")

				yield* write(reporter, agentSource("Reporter"))
				expect(rows(yield* apply([reporter]))[0]?.action).toBe("create")
			}),
		),
	))

it("keeps nested project definitions out of the parent discovery scope", () =>
	Effect.runPromise(
		testProject(({ apply, write, file, run }) =>
			Effect.gen(function* () {
				yield* write(reporter, agentSource("Reporter"))
				const nested = "export"
				yield* write(`${nested}/${reporter}`, agentSource("Already managed"))
				const nestedLock = file(`${nested}/checkfu-lock.json`)
				const nestedRows = rows(
					yield* run(["apply", "--lock-file", nestedLock, "--yes", file(nested)]),
				)
				expect(nestedRows).toHaveLength(1)
				expect(rows(yield* apply(["."], ["--dry-run"])).map(({ file }) => file)).toEqual([
					`./${reporter}`,
				])
				for (const input of [nested, `${nested}/${reporter}`]) {
					const explicit = yield* apply([input], ["--dry-run"])
					expect(explicit.exitCode).toBe(USAGE_EXIT_CODE)
					expect(explicit.stderr).toContain("nested project")
					expect(explicit.stderr).toContain(nestedLock)
				}
				expect(
					rows(yield* run(["apply", "--lock-file", nestedLock, "--dry-run"]))[0],
				).toMatchObject({
					action: "unchanged",
					id: idOf(nestedRows, reporter),
				})
			}),
		),
	))

it("skips JSON Schemas during directory discovery and rejects selecting them explicitly", () =>
	Effect.runPromise(
		testProject(({ apply, write }) =>
			Effect.gen(function* () {
				const schema = "public/schemas/apply/agent.json"
				yield* write(
					schema,
					JSON.stringify({
						$schema: "https://json-schema.org/draft/2020-12/schema",
						type: "object",
						properties: { name: { type: "string" } },
					}),
				)
				yield* write(reporter, agentSource("Reporter"))
				expect(rows(yield* apply(["."], ["--dry-run"])).map(({ file }) => file)).toEqual([
					`./${reporter}`,
				])
				const explicit = yield* apply([schema], ["--dry-run"])
				expect(explicit.exitCode).toBe(USAGE_EXIT_CODE)
				expect(explicit.stderr).toContain("found a JSON Schema")
			}),
		),
	))
