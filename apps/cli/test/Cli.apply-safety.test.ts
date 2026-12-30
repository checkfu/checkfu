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
import { ERROR_CODES } from "@checkfu/sdk"
import type { Automation } from "@checkfu/sdk/Api"
import { hashOf } from "../src/Project/Plan.ts"
import { ProjectFilesystem } from "../src/Project/Filesystem.ts"
import { withProjectLock } from "../src/Project/Lockfile.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions, CliRunResult } from "./helpers/CliHarness.ts"

const model = "fixture-model"
const cloud = "environments/cloud.yaml"
const reporter = "agents/reporter.yaml"
const report = "automations/report.yaml"

const agentSource = (name: string) => `name: ${name}\nmodel: ${model}\n`
const reportSource = (
	name: string,
	agent = "../agents/reporter.yaml",
	environment = "../environments/cloud.yaml",
) =>
	[
		"name: " + name,
		"agent: " + agent,
		"environment_id: " + environment,
		"initial_events: [{type: user.message, content: [{type: text, text: Write the report.}]}]",
		"schedule: {type: cron, expression: '0 9 * * *', timezone: UTC}",
		"",
	].join("\n")

// Only the API can refuse this: the CLI does not compare a schedule with the clock.
const pastSchedule = (source: string) =>
	source.replace(/^schedule: .*$/mu, "schedule: {type: once, at: '2020-01-01T00:00:00Z'}")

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
		yield* write(report, reportSource("Morning report"))
	})

it("blocks a missing step Skill before creating dependencies or applying a node-only edit", () =>
	Effect.runPromise(
		testProject(({ apply, run, write }) =>
			Effect.gen(function* () {
				const missing = "art_00000000000000000000abcd"
				const workflow = (mount: boolean) =>
					JSON.stringify({
						name: "Report",
						start: "write",
						nodes: {
							write: {
								type: "agent",
								agent: "../agents/reporter.yaml",
								environment_id: "../environments/cloud.yaml",
								prompt: "Report",
								resources: mount ? [{ type: "skill", artifact_id: missing, version: 1 }] : [],
								then: { done: null, error: null, needs_action: null },
							},
						},
					})
				yield* write(cloud, "name: Cloud\n")
				yield* write(reporter, agentSource("Reporter"))
				const blocked = Effect.gen(function* () {
					yield* write(report, workflow(true))
					const plan = yield* apply([report], ["--dry-run"])
					expect(plan.exitCode, plan.stderr).toBe(0)
					expect(JSON.parse(plan.stdout)).toContainEqual(
						expect.objectContaining({
							file: `./${report}`,
							action: "blocked",
							reason: `Artifact ${missing} not found.`,
						}),
					)
					const refused = yield* apply([report])
					expect(refused.exitCode).not.toBe(0)
					expect(refused.stderr).toContain(missing)
				})
				yield* blocked
				expect(JSON.parse((yield* run(["environments", "list"])).stdout).data).toEqual([])
				yield* write(report, workflow(false))
				rows(yield* apply([report]))
				yield* blocked
			}),
		),
	))

it("creates nothing when an Agent names a Skill this workspace does not have", () =>
	Effect.runPromise(
		testProject(({ apply, run, write }) =>
			Effect.gen(function* () {
				const missing = "art_00000000000000000000abcd"
				yield* write(cloud, "name: Cloud\n")
				yield* write(
					reporter,
					`${agentSource("Reporter")}skills: [{type: skill, artifact_id: ${missing}}]\n`,
				)
				yield* write(report, reportSource("Morning report"))

				const plan = JSON.parse((yield* apply([report], ["--dry-run"])).stdout)
				expect(plan).toContainEqual(
					expect.objectContaining({
						file: `./${reporter}`,
						action: "blocked",
						reason: `Artifact ${missing} not found.`,
					}),
				)

				const refused = yield* apply([report])
				expect(refused.exitCode).not.toBe(0)
				expect(refused.stderr).toContain(missing)
				const environments = yield* run(["environments", "list"])
				expect(JSON.parse(environments.stdout).data).toEqual([])

				const unreadable = yield* apply([report], ["--dry-run"], {
					interceptFetch: (next, request) =>
						new URL(request.url).pathname.endsWith("/skill")
							? Promise.resolve(
									Response.json(
										{
											type: "error",
											error: {
												type: "permission_error",
												message: "This key cannot read Artifacts.",
											},
											request_id: "req_1",
										},
										{ status: 403 },
									),
								)
							: next(request),
				})
				expect(JSON.parse(unreadable.stdout)).toContainEqual(
					expect.objectContaining({ file: `./${reporter}`, action: "create" }),
				)
			}),
		),
	))

it("says that a new Automation starts by itself, before and when it is created", () =>
	Effect.runPromise(
		testProject(({ apply, write }) =>
			Effect.gen(function* () {
				const event = "automations/on-failure.yaml"
				const manual = "automations/manual.yaml"
				const scheduled = reportSource("Morning report").replace("UTC", "America/New_York")
				const unscheduled = (name: string) => reportSource(name).replace(/^schedule: .*\n/mu, "")
				yield* write(cloud, "name: Cloud\n")
				yield* write(reporter, agentSource("Reporter"))
				yield* write(report, scheduled)
				yield* write(
					event,
					`${unscheduled("On failure")}platform_triggers: [{event: file.created}]\n`,
				)
				yield* write(manual, unscheduled("Manual"))
				const reasons = (result: CliRunResult) =>
					Object.fromEntries(
						(JSON.parse(result.stdout) as ReadonlyArray<Row & { readonly reason?: string }>).map(
							({ file, reason }) => [file, reason],
						),
					)
				const files = [report, event, manual]

				for (const flags of [["--dry-run"], ["--yes"]]) {
					const said = reasons(yield* apply(files, flags))
					expect(said[`./${report}`]).toMatch(
						/^It is active at once: its next run is \d{4}-\d\d-\d\d 09:00 \(America\/New_York\)\./u,
					)
					expect(said[`./${report}`]).toContain("automations pause")
					expect(said[`./${event}`]).toContain("it runs on file.created")
					expect(said[`./${manual}`]).toBeUndefined()
				}

				yield* write(report, scheduled.replace("0 9", "0 10"))
				expect(reasons(yield* apply(files))[`./${report}`]).toBeUndefined()
			}),
		),
	))

it(
	"shows each deferred attachment by its project path before applying the Automation update",
	() =>
		Effect.runPromise(
			testProject((project) =>
				Effect.gen(function* () {
					const { apply, run, write } = project
					yield* standardProject(project)
					const originalStore = "memory_stores/existing.yaml"
					const originalVault = "vaults/existing.yaml"
					yield* write(originalStore, "name: Existing store\n")
					yield* write(originalVault, "display_name: Existing vault\n")
					const initial = rows(yield* apply([report, originalStore, originalVault]))
					const id = idOf(initial, report)
					const store = idOf(initial, originalStore)
					const vault = idOf(initial, originalVault)

					const stores = ["memory_stores/a.yaml", "memory_stores/b.yaml"] as const
					const vaults = ["vaults/first.yaml", "vaults/second.yaml"] as const
					for (const path of stores) {
						yield* write(path, "name: " + path + "\n")
					}
					for (const path of vaults) {
						yield* write(path, "display_name: " + path + "\n")
					}
					const proposed =
						reportSource("Morning report") +
						`vault_ids: [../${vaults[0]}, ${vault}, ../${vaults[1]}]\n` +
						`resources:\n` +
						`  - {type: memory_store, memory_store_id: ../${stores[0]}, instructions: Read first}\n` +
						`  - {type: memory_store, memory_store_id: ../${originalStore}}\n` +
						`  - {type: memory_store, memory_store_id: ../${stores[1]}, instructions: Read second}\n`
					yield* write(report, proposed)

					const writes: Array<string> = []
					const preview = yield* apply([report], ["--dry-run"], {
						interceptFetch: (next, request) => {
							if (request.method !== "GET") {
								writes.push(request.method)
							}
							return next(request)
						},
					})
					const row = rows(preview).find(({ file }) => file === `./${report}`)
					expect(row).toMatchObject({
						action: "update",
						id,
						changes: {
							vault_ids: { from: [], to: [`./${vaults[0]}`, vault, `./${vaults[1]}`] },
							resources: {
								from: [],
								to: [
									{ memory_store_id: `./${stores[0]}`, instructions: "Read first" },
									{ memory_store_id: store },
									{ memory_store_id: `./${stores[1]}`, instructions: "Read second" },
								],
							},
						},
					})
					expect(writes).toEqual([])
					const applied = rows(yield* apply([report]))
					const result = yield* run(["automations", "retrieve", "--automation-id", id])
					expect(result.exitCode, result.stderr).toBe(0)
					expect(JSON.parse(result.stdout)).toMatchObject({
						vault_ids: [idOf(applied, vaults[0]), vault, idOf(applied, vaults[1])],
						resources: [
							{ memory_store_id: idOf(applied, stores[0]), instructions: "Read first" },
							{ memory_store_id: store },
							{ memory_store_id: idOf(applied, stores[1]), instructions: "Read second" },
						],
					})
					expect(
						rows(yield* apply([report], ["--dry-run"])).every(
							({ action }) => action === "unchanged",
						),
					).toBe(true)
				}),
			),
		),
	30_000,
)

it("keeps an unchanged Automation unchanged when a file it refers to is blocked, and never plans a path for an id", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, run } = project
				yield* standardProject(project)
				const initial = rows(yield* apply([report]))
				const environmentId = idOf(initial, cloud)
				const agentId = idOf(initial, reporter)

				const editedEnvironment = yield* run(
					["environments", "update", "--environment-id", environmentId],
					{ stdin: JSON.stringify({ description: "Edited outside git" }) },
				)
				expect(editedEnvironment.exitCode, editedEnvironment.stderr).toBe(0)
				const afterEnvironment = rows(yield* apply([report], ["--dry-run"]))
				expect(afterEnvironment.find((row) => row.file === `./${cloud}`)?.action).toBe("blocked")
				expect(afterEnvironment.find((row) => row.file === `./${report}`)).toMatchObject({
					action: "unchanged",
				})

				const editedAgent = yield* run(["agents", "update", "--agent-id", agentId], {
					stdin: JSON.stringify({ version: 1, system: "Edited outside git" }),
				})
				expect(editedAgent.exitCode, editedAgent.stderr).toBe(0)
				const afterAgent = yield* apply([report], ["--dry-run"])
				const planned = rows(afterAgent)
				expect(planned.find((row) => row.file === `./${report}`)).toMatchObject({
					action: "blocked",
					reason: expect.stringContaining(`Depends on ./${reporter}`),
				})
				expect(afterAgent.stdout).not.toContain("../")
			}),
		),
	))

it("says how to keep an edit made elsewhere beside a change of the file, and names both", () =>
	Effect.runPromise(
		testProject(({ write, apply, run }) =>
			Effect.gen(function* () {
				const agent = (fields: Record<string, string>) =>
					write(reporter, JSON.stringify({ name: "Reporter", model, ...fields }))
				yield* agent({ system: "Be brief." })
				const agentId = idOf(rows(yield* apply([reporter])), reporter)
				const edited = yield* run(["agents", "update", "--agent-id", agentId], {
					stdin: JSON.stringify({ version: 1, system: "Start with the numbers." }),
				})
				expect(edited.exitCode, edited.stderr).toBe(0)

				yield* agent({ system: "Start with the numbers.", description: "Nightly report" })
				const refused = yield* apply([reporter])
				expect(refused.exitCode).toBe(2)
				expect(refused.stderr).toContain(
					"This file differs from it in description. Since the last apply, system changed remotely.",
				)
				expect(refused.stderr).toContain(
					"To keep both, first apply the file with only the remote values, then your change.",
				)

				yield* agent({ system: "Start with the numbers." })
				expect(rows(yield* apply([reporter]))[0]?.action).toBe("unchanged")
				yield* agent({ system: "Start with the numbers.", description: "Nightly report" })
				expect(rows(yield* apply([reporter]))[0]).toMatchObject({
					action: "update",
					fields: ["description"],
				})
				expect(
					JSON.parse((yield* run(["agents", "retrieve", "--agent-id", agentId])).stdout),
				).toMatchObject({ system: "Start with the numbers.", description: "Nightly report" })
			}),
		),
	))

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
				expect(refused.stderr).toMatch(
					/Remote configuration changed\. This file differs from it in .*metadata.* pull their commit/u,
				)
				expect(refused.stderr).toContain("--dry-run prints both values")
				expect(rows(yield* apply([reporter], ["--dry-run"]))[0]).toMatchObject({
					changes: {
						metadata: { from: { source: "remote" }, to: { source: "local" } },
					},
				})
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
				yield* fs.remove(file(cloud))
				yield* fs.remove(file("automations"), { recursive: true })

				expect(rows(yield* apply(["agents"], ["--yes", "--prune"]))).toEqual([
					{ file: `./${reporter}`, action: "unchanged", id: idOf(created, reporter) },
					{ file: `./${spare}`, action: "archive", id: idOf(created, spare) },
				])
				const untouched = yield* run([
					"automations",
					"retrieve",
					"--automation-id",
					idOf(created, report),
				])
				expect(JSON.parse(untouched.stdout)).toMatchObject({ status: "active" })
				expect(yield* readLock).toMatchObject({
					resources: {
						[`./${cloud}`]: { id: idOf(created, cloud) },
						[`./${report}`]: { id: idOf(created, report) },
					},
				})
				expect(rows(yield* apply(["automations"], ["--yes", "--prune"]))).toEqual([
					{ file: `./${report}`, action: "archive", id: idOf(created, report) },
				])
				expect(rows(yield* apply([], ["--dry-run", "--prune"]))).toContainEqual({
					file: `./${cloud}`,
					action: "archive",
					id: idOf(created, cloud),
				})
			}),
		),
	))

it("blocks a first directory apply before any writes when a typed file is malformed", () =>
	Effect.runPromise(
		testProject(({ apply, write, run }) =>
			Effect.gen(function* () {
				yield* write("one.yaml", "type: agent\n" + agentSource("Valid"))
				yield* write("config.yaml", "nested:\n  type: agent\nother: [")
				yield* write("unrelated.yaml", "type: pipeline\nsteps: [")
				expect(rows(yield* apply(["."], ["--dry-run"]))).toMatchObject([{ file: "./one.yaml" }])
				for (const suffix of ["model: repeated", "metadata: ["]) {
					yield* write("two.yaml", "type: agent\n" + agentSource("Broken") + suffix)
					for (const result of [
						yield* apply(["two.yaml"], ["--dry-run"]),
						yield* apply(["."], ["--dry-run"]),
						yield* apply(["."]),
					]) {
						expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
						expect(result.stderr).toContain("two.yaml")
					}
				}
				const agents = yield* run(["agents", "list"])
				expect(JSON.parse(agents.stdout)).toMatchObject({ data: [] })
			}),
		),
	))

it("uses tracked kinds on pathless and directory applies and validates authored references", () =>
	Effect.runPromise(
		testProject(({ apply, write }) =>
			Effect.gen(function* () {
				yield* write("a.yaml", agentSource("Reporter"))
				yield* write(cloud, "name: Cloud\n")
				yield* write(report, reportSource("Report", "../a.yaml"))
				const fromAgent = rows(yield* apply(["a.yaml", report], ["--dry-run"]))
				const fromAutomation = rows(yield* apply([report, "a.yaml"], ["--dry-run"]))
				expect(fromAgent).toEqual(fromAutomation)
				expect(fromAgent.map(({ file }) => file)).toContain("./a.yaml")
				const created = rows(yield* apply([report]))
				expect(rows(yield* apply([])).map((row) => row.action)).toEqual([
					"unchanged",
					"unchanged",
					"unchanged",
				])
				expect(rows(yield* apply(["."], ["--dry-run"]))).toContainEqual({
					file: "./a.yaml",
					action: "unchanged",
					id: idOf(created, "a.yaml"),
				})

				yield* write(report, reportSource("Report", "{path: ../a.yaml, id: agent_other}"))
				const ambiguous = yield* apply([report], ["--dry-run"])
				expect(ambiguous.exitCode).toBe(USAGE_EXIT_CODE)
				expect(ambiguous.stderr).toContain("agent")

				yield* write(report, reportSource("Report", "../a.yaml"))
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
						failure: { message: expect.stringContaining("Another apply or export holds") },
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

it("accepts nested Automation project paths beyond the remote ID length", () =>
	Effect.runPromise(
		testProject(({ write, apply }) =>
			Effect.gen(function* () {
				const folder = ["a".repeat(85), "b".repeat(85), "c".repeat(85)].join("/")
				const agent = `${folder}/agent.yaml`
				const environment = `${folder}/environment.yaml`
				yield* write(agent, agentSource("Nested agent"))
				yield* write(environment, "name: Nested environment\n")
				for (const [index, reference] of [agent, { path: agent, version: 1 }].entries()) {
					const definition = `automation-${index}.yaml`
					yield* write(
						definition,
						reportSource(
							`Nested report ${index}`,
							JSON.stringify(reference),
							JSON.stringify(environment),
						),
					)
					const result = yield* apply([definition])
					expect(result.exitCode, result.stderr).toBe(0)
					expect(rows(result)).toContainEqual(
						expect.objectContaining({ file: `./${definition}`, action: "create" }),
					)
				}
				yield* write(
					"bad.yaml",
					"type: automation\n" + reportSource("Bad reference", "a".repeat(257), "env_example"),
				)
				const invalid = yield* apply(["bad.yaml"], ["--dry-run"])
				expect(invalid.exitCode).toBe(USAGE_EXIT_CODE)
				expect(invalid.stderr).toContain("agent")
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
	{
		path: "./environments//cloud.yaml",
		entries: {
			pending_creates: {
				[`./${report}`]: {
					kind: "automation",
					key: "cli_original",
					hash: lockHash,
					dependencies: {
						agent: { id: "agent_reporter", version: 1, path: `./${reporter}` },
						environment_id: { id: "env_cloud", path: "./environments//cloud.yaml" },
					},
				},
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
						expect(result.stderr).toContain("restore it from version control")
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
				yield* fs.remove(file(report))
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
				const replacement = "agents/replacement-�.yaml"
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
				const kinds = ["agent", "environment", "automation"] as const
				const ids = ["agent_good-1", "env_good-1", "auto_good-1"] as const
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
])("uses the on-disk spelling for %s aliases in paths and references", (_, name, alternate) =>
	Effect.runPromise(
		testProject(({ fs, file, write, apply, readLock, run }) =>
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

				yield* write(cloud, "name: Cloud\n")
				yield* write(report, reportSource("Report", `../${alias}`))
				const applied = rows(yield* apply([alias, report]))
				expect(applied.filter(({ file: path }) => path.startsWith("./agents/"))).toEqual([
					expect.objectContaining({ file: `./${selected}`, action: "unchanged", id }),
				])
				const deployed = yield* run([
					"automations",
					"retrieve",
					"--automation-id",
					idOf(applied, report),
				])
				expect(JSON.parse(deployed.stdout)).toMatchObject({ agent: { id } })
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
					for (const selection of [[stored], [report]]) {
						const rejected = yield* apply(selection)
						expect(rejected.exitCode).toBe(USAGE_EXIT_CODE)
						expect(rejected.stderr).toContain(`the file is spelled ./${stored} on disk`)
						expect(yield* fs.readFileString(lockFile)).toBe(oldSpelling)
					}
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

it("rejects explicit inputs and references beneath a symlinked directory", () =>
	Effect.runPromise(
		testProject(({ fs, file, write, apply }) =>
			Effect.gen(function* () {
				const outside = yield* fs.makeTempDirectoryScoped()
				const path = yield* Path.Path
				yield* fs.writeFileString(path.join(outside, "agent.yaml"), agentSource("Outside"))
				yield* fs.symlink(outside, file("linked"))
				const explicit = yield* apply(["linked/agent.yaml"], ["--dry-run"])
				expect(explicit.exitCode).toBe(USAGE_EXIT_CODE)
				expect(explicit.stderr).toContain("symbolic link")
				yield* write(cloud, "name: Cloud\n")
				yield* write(report, reportSource("Report", "../linked/agent.yaml"))
				const reference = yield* apply([report], ["--dry-run"])
				expect(reference.exitCode).toBe(USAGE_EXIT_CODE)
				expect(reference.stderr).toContain("symbolic link")
				expect(yield* fs.exists(file("checkfu-lock.json"))).toBe(false)
			}),
		),
	))

it("clears a definitive create rejection so an archived reference can be corrected", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, run, readLock } = project
				yield* standardProject(project)
				const created = rows(yield* apply([reporter, cloud]))
				const archivedId = idOf(created, reporter)
				expect((yield* run(["agents", "archive", "--agent-id", archivedId])).exitCode).toBe(0)
				yield* write(report, reportSource("Report", archivedId, idOf(created, cloud)))
				const refused = yield* apply([report])
				expect(refused.exitCode).toBe(CONFLICT_EXIT_CODE)
				expect(refused.stderr).toContain("archived")
				expect(yield* readLock).not.toHaveProperty("pending_creates")

				const spare = "agents/spare.yaml"
				yield* write(spare, agentSource("Replacement"))
				const fixed = rows(yield* apply([spare]))
				yield* write(report, reportSource("Report", idOf(fixed, spare), idOf(created, cloud)))
				expect(rows(yield* apply([report]))[0]?.action).toBe("create")
			}),
		),
	))

it.each(["fresh", "lost success", "unconfirmed"] as const)(
	"handles an Automation create with an archived Memory Store, or a lost answer (%s)",
	(outcome) =>
		Effect.runPromise(
			testProject((project) =>
				Effect.gen(function* () {
					const { apply, write, run, readLock } = project
					yield* standardProject(project)
					const dependencies = rows(yield* apply([reporter, cloud]))
					const definition = reportSource(
						"Report",
						idOf(dependencies, reporter),
						idOf(dependencies, cloud),
					)
					const created = yield* run(["memory-stores", "create", "--name", "Team notes"])
					expect(created.exitCode).toBe(0)
					const memoryStore = yield* Schema.decodeEffect(
						Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
					)(created.stdout)
					const archiveStore = run([
						"memory-stores",
						"archive",
						"--memory-store-id",
						memoryStore.id,
					])
					if (outcome !== "lost success") {
						expect((yield* archiveStore).exitCode).toBe(0)
					}
					yield* write(
						report,
						definition +
							"resources: [{type: memory_store, memory_store_id: " +
							memoryStore.id +
							"}]\n",
					)
					const sent: Array<string | null> = []
					const applyReport = (interrupt: boolean) =>
						apply([report], ["--yes"], {
							interceptFetch: async (next, request) => {
								if (
									request.method !== "POST" ||
									new URL(request.url).pathname !== "/v1/automations"
								) {
									return next(request)
								}
								sent.push(request.headers.get("idempotency-key"))
								if (interrupt && outcome === "unconfirmed") {
									throw new Error("The create was not observed.")
								}
								const response = await next(request)
								if (interrupt && outcome === "lost success") {
									expect(response.ok).toBe(true)
									throw new Error("The committed receipt was lost.")
								}
								if (response.status === 409) {
									expect(await response.clone().json()).toMatchObject({
										error: { code: ERROR_CODES.automationMemoryStoreArchived },
									})
								}
								return response
							},
						})

					const first = yield* applyReport(outcome !== "fresh")
					if (outcome === "fresh") {
						expect(first.exitCode).toBe(CONFLICT_EXIT_CODE)
						expect(first.stderr).toContain("is archived")
						expect(yield* readLock).not.toHaveProperty("pending_creates")
						yield* write(report, definition)
						expect(rows(yield* applyReport(false))[0]?.action).toBe("create")
						expect(sent).toHaveLength(2)
						expect(sent[0]).not.toBe(sent[1])
					} else {
						expect(first.exitCode).toBe(RETRY_EXIT_CODE)
						const before = (yield* readLock).pending_creates
						expect(Object.values(before ?? {})).toEqual([expect.objectContaining({ key: sent[0] })])
						if (outcome === "lost success") {
							expect(rows(yield* applyReport(false))[0]?.action).toBe("create")
							expect(yield* readLock).not.toHaveProperty("pending_creates")
						} else {
							expect((yield* applyReport(false)).exitCode).toBe(CONFLICT_EXIT_CODE)
							expect((yield* readLock).pending_creates).toEqual(before)
							yield* write(report, definition)
							expect((yield* applyReport(false)).exitCode).toBe(USAGE_EXIT_CODE)
						}
						expect(sent).toEqual([sent[0], sent[0]])
					}
					const listing = yield* run(["automations", "list"])
					expect(listing.exitCode).toBe(0)
					expect(JSON.parse(listing.stdout)).toMatchObject({
						data: outcome === "unconfirmed" ? [] : [expect.objectContaining({ name: "Report" })],
					})
				}),
			),
		),
	30_000,
)

it(
	"recovers a pending Agent only with the same definition",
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
					const pending = (yield* readLock).pending_creates
					expect(pending?.[`./${reporter}`]).toMatchObject({ key: requests[0]?.key })

					yield* write(reporter, source + "description: Changed\n")
					expect((yield* applyAgent(false, ["--yes", "--force"])).exitCode).toBe(USAGE_EXIT_CODE)
					expect((yield* readLock).pending_creates).toEqual(pending)
					expect(requests).toHaveLength(1)

					yield* write(reporter, source)
					const id = idOf(rows(yield* applyAgent(false)), reporter)
					expect(requests).toEqual([requests[0], requests[0]])
					expect(yield* readLock).not.toHaveProperty("pending_creates")
					expect(rows(yield* applyAgent(false))).toMatchObject([{ action: "unchanged", id }])
					expect(requests).toHaveLength(2)
					const listed = yield* run(["agents", "list"])
					expect(listed.exitCode).toBe(0)
					expect(JSON.parse(listed.stdout)).toMatchObject({
						data: [expect.objectContaining({ id, version: 1 })],
					})
				}),
			),
		),
	30_000,
)

it("clears a pending Automation create when admission rejects an archived Agent", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, run, readLock } = project
				yield* standardProject(project)
				const dependencies = rows(yield* apply([reporter, cloud]))
				const agent = idOf(dependencies, reporter)
				const environment = idOf(dependencies, cloud)
				yield* write(report, reportSource("Report", agent, environment))
				const interrupted = yield* apply([report], ["--yes"], {
					interceptFetch: (next, request) =>
						request.method === "POST" && new URL(request.url).pathname === "/v1/automations"
							? Promise.reject(new Error("Connection lost before send."))
							: next(request),
				})
				expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
				expect(yield* readLock).toHaveProperty("pending_creates")
				expect((yield* run(["agents", "archive", "--agent-id", agent])).exitCode).toBe(0)
				const refused = yield* apply([report])
				expect(refused.exitCode).toBe(CONFLICT_EXIT_CODE)
				expect(refused.stderr).toContain("archived")
				expect(yield* readLock).not.toHaveProperty("pending_creates")
				const replacement = "agents/replacement.yaml"
				yield* write(replacement, agentSource("Replacement"))
				const fixed = rows(yield* apply([replacement]))
				yield* write(report, reportSource("Report", idOf(fixed, replacement), environment))
				expect(rows(yield* apply([report]))[0]?.action).toBe("create")
			}),
		),
	))

it("reports a workflow that names a missing step before writing anything", () =>
	Effect.runPromise(
		testProject(({ apply, write, run }) =>
			Effect.gen(function* () {
				yield* write("one.yaml", "type: agent\n" + agentSource("Valid"))
				yield* write(
					"flow.yaml",
					`type: automation
name: Flow
agent: ./one.yaml
start: begin
nodes:
  choose:
    type: if
    cases:
      - when: { all: [{ value: "{{nodes.gone.output}}", op: exists }] }
        then: finsh
    else: null
  finish: { type: end, result: Done }
`,
				)
				for (const options of [["--dry-run"], []]) {
					const refused = yield* apply(["."], options)
					expect(refused.exitCode, refused.stderr).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain('./flow.yaml: start names "begin", which is not a node.')
					expect(refused.stderr).toContain('./flow.yaml: choose: "finsh" is not a node.')
				}
				const agents = yield* run(["agents", "list"])
				expect(JSON.parse(agents.stdout)).toMatchObject({ data: [] })
			}),
		),
	))

it("reports a schedule that cannot fire before writing anything", () =>
	Effect.runPromise(
		testProject(({ apply, write, run }) =>
			Effect.gen(function* () {
				yield* write("one.yaml", "type: agent\n" + agentSource("Valid"))
				yield* write(
					"flow.yaml",
					`type: automation
name: Flow
schedule: { type: cron, expression: "61 * * * *", timezone: UTC }
start: finish
nodes:
  finish: { type: end, result: Done }
`,
				)
				for (const options of [["--dry-run"], []]) {
					const refused = yield* apply(["."], options)
					expect(refused.exitCode, refused.stderr).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain(
						'./flow.yaml: The cron expression "61 * * * *" is unusable at "61"',
					)
				}
				const agents = yield* run(["agents", "list"])
				expect(JSON.parse(agents.stdout)).toMatchObject({ data: [] })
			}),
		),
	))

it("names the file the API refuses and the files applied before it", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write } = project
				yield* standardProject(project)
				yield* write(report, pastSchedule(reportSource("Morning report")))
				const refused = yield* apply([cloud, reporter, report])
				expect(refused.exitCode).not.toBe(0)
				expect(refused.stderr).toContain(`./${report}: API error (400 invalid_request_error)`)
				expect(refused.stderr).toContain(`Applied before it: ./${cloud}, ./${reporter}.`)
			}),
		),
	))

it("sends an automation patch with a revision and preserves a concurrent schedule edit", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, run, write } = project
				yield* standardProject(project)
				const id = idOf(rows(yield* apply([report])), report)
				yield* write(report, reportSource("New name"))
				let sent: unknown
				const attempted = yield* apply([report], ["--yes"], {
					interceptFetch: async (next, request) => {
						if (
							request.method === "POST" &&
							new URL(request.url).pathname === `/v1/automations/${id}`
						) {
							sent = await request.clone().json()
							const headers = new Headers(request.headers)
							headers.delete("content-length")
							headers.set("content-type", "application/json")
							const result = await next(
								new Request(request.url, {
									method: "POST",
									headers,
									body: JSON.stringify({ schedule: { expression: "0 10 * * *" } }),
								}),
							)
							expect(result.status).toBe(200)
						}
						return next(request)
					},
				})
				expect(sent).toEqual({ name: "New name", revision: 1 })
				expect(attempted.exitCode).toBe(CONFLICT_EXIT_CODE)
				expect(attempted.stderr).toContain("automation changed")
				const current = yield* run(["automations", "retrieve", "--automation-id", id])
				expect(JSON.parse(current.stdout)).toMatchObject({
					name: "Morning report",
					schedule: { expression: "0 10 * * *" },
				})
			}),
		),
	))

it("uses the literal agent version reviewed during each apply", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, readLock, run, write } = project
				yield* standardProject(project)
				const dependencies = rows(yield* apply([reporter, cloud]))
				const agentId = idOf(dependencies, reporter)
				const environmentId = idOf(dependencies, cloud)
				yield* write(report, reportSource("Report", agentId, environmentId))
				const id = idOf(rows(yield* apply([report])), report)
				const before = yield* readLock
				const expectedAgent = (version: number) => ({ id: agentId, version })
				const remote = () =>
					run(["automations", "retrieve", "--automation-id", id]).pipe(
						Effect.map((result) => JSON.parse(result.stdout) as Automation),
					)
				const writes: Array<unknown> = []
				let agentReads = 0
				const moveHead = (version: number): CliRunOptions => ({
					interceptFetch: async (next, request) => {
						if (request.method === "POST") {
							writes.push(await request.clone().json())
						}
						const response = await next(request)
						if (
							request.method === "GET" &&
							new URL(request.url).pathname === `/v1/agents/${agentId}`
						) {
							agentReads += 1
							if (agentReads === 1) {
								const headers = new Headers(request.headers)
								headers.set("content-type", "application/json")
								const updated = await next(
									new Request(request.url, {
										method: "POST",
										headers,
										body: JSON.stringify({ version, name: `Agent head ${version + 1}` }),
									}),
								)
								expect(updated.status).toBe(200)
							}
						}
						return response
					},
				})

				const unchanged = yield* apply([report], [], moveHead(1))
				expect(writes).toEqual([])
				expect(agentReads).toBe(1)
				expect(rows(unchanged)).toEqual([{ action: "unchanged", file: `./${report}`, id }])
				expect(yield* readLock).toEqual(before)
				expect((yield* remote()).agent).toEqual(expectedAgent(1))

				const approval = yield* apply([report], [])
				expect(approval.exitCode).toBe(USAGE_EXIT_CODE)
				expect(approval.stderr).toContain("--yes")
				expect(JSON.parse(approval.stdout)).toMatchObject([{ action: "update", fields: ["agent"] }])
				yield* write(report, reportSource("Updated report", agentId, environmentId))
				agentReads = 0
				const update = yield* apply([report], ["--yes"], moveHead(2))
				expect(rows(update)).toMatchObject([{ action: "update", fields: ["name", "agent"] }])
				expect(writes).toEqual([
					{ name: "Updated report", agent: { type: "agent", ...expectedAgent(2) }, revision: 1 },
				])
				expect(agentReads).toBe(1)
				const confirmed = yield* remote()
				expect(confirmed.agent).toEqual(expectedAgent(2))
				expect((yield* readLock).resources[`./${report}`]?.hash).toBe(hashOf(confirmed))

				expect(rows(yield* apply([report]))).toMatchObject([
					{ action: "update", fields: ["agent"] },
				])
				expect((yield* remote()).agent).toEqual(expectedAgent(3))
				yield* write(
					report,
					reportSource(
						"Updated report",
						`{type: agent, id: ${agentId}, version: 1}`,
						environmentId,
					),
				)
				expect(rows(yield* apply([report])).at(0)?.action).toBe("update")
				expect((yield* remote()).agent).toEqual(expectedAgent(1))
			}),
		),
	))

it("resolves each shared agent once per preview or apply", () =>
	Effect.runPromise(
		testProject(({ apply, file, fs, run, write }) =>
			Effect.gen(function* () {
				const backup = "agents/backup.yaml"
				yield* write(reporter, agentSource("Reporter"))
				yield* write(backup, agentSource("Backup"))
				yield* write(cloud, "name: Cloud\n")
				const dependencies = rows(yield* apply([reporter, backup, cloud]))
				const a = idOf(dependencies, reporter)
				const b = idOf(dependencies, backup)
				const environment = idOf(dependencies, cloud)
				const bump = (version: number) =>
					run(["agents", "update", "--agent-id", a], {
						stdin: JSON.stringify({ version, name: "Reporter v" + (version + 1) }),
					}).pipe(Effect.map((result) => expect(result.exitCode, result.stderr).toBe(0)))
				for (const version of [1, 2, 3, 4]) {
					yield* bump(version)
				}

				const pin = (id: string, version: number) => ({ type: "agent", id, version })
				const definitions = [
					{ file: "automations/01-first.yaml", name: "First report", agent: a },
					{ file: "automations/02-backup.yaml", name: "Backup report", agent: b },
					{ file: "automations/03-later.yaml", name: "Later report", agent: a },
					{
						file: "automations/04-pinned.yaml",
						name: "Pinned report",
						agent: JSON.stringify(pin(a, 4)),
					},
				]
				for (const definition of definitions) {
					yield* write(
						definition.file,
						reportSource(definition.name, definition.agent, environment),
					)
				}
				const files = definitions.map((definition) => definition.file)
				const before = yield* fs.readFileString(file("checkfu-lock.json"))
				const observe = (missing?: string) => {
					const reads = new Map<string, number>()
					const writes: Array<unknown> = []
					const options: CliRunOptions = {
						interceptFetch: async (next, request) => {
							const pathname = new URL(request.url).pathname
							if (request.method === "POST") {
								writes.push(await request.clone().json())
							}
							if (request.method !== "GET" || !pathname.startsWith("/v1/agents/")) {
								return next(request)
							}
							const id = pathname.slice("/v1/agents/".length)
							const count = (reads.get(id) ?? 0) + 1
							reads.set(id, count)
							if (id === missing) {
								return Response.json(
									{ error: { type: "not_found_error", message: "Agent unavailable." } },
									{ status: 404 },
								)
							}
							const response = await next(request)
							if (id !== a || count === 1) {
								return response
							}
							const agent = (await response.json()) as { readonly version: number }
							return Response.json({ ...agent, version: agent.version + 1 })
						},
					}
					return { reads, writes, options }
				}
				const expected = (version: number) => {
					const agents = [pin(a, version), pin(b, 1), pin(a, version), pin(a, 4)]
					return definitions.map((definition, index) => ({
						file: "./" + definition.file,
						configuration: { name: definition.name, agent: agents[index] },
					}))
				}
				const onceEach = new Map([
					[a, 1],
					[b, 1],
				])
				const preview = (version: number) =>
					Effect.gen(function* () {
						const observed = observe()
						const planned = rows(yield* apply(files, ["--dry-run"], observed.options))
						expect(planned).toMatchObject(expected(version))
						expect(observed.reads).toEqual(onceEach)
						expect(observed.writes).toEqual([])
						expect(yield* fs.readFileString(file("checkfu-lock.json"))).toBe(before)
					})

				yield* preview(5)
				yield* bump(5)
				yield* preview(6)
				const failed = observe(b)
				const refused = yield* apply(files, ["--yes"], failed.options)
				expect(refused.exitCode).toBe(NOT_FOUND_EXIT_CODE)
				expect(failed.writes).toEqual([])
				expect(yield* fs.readFileString(file("checkfu-lock.json"))).toBe(before)

				const applied = observe()
				expect(
					rows(yield* apply(files, ["--yes"], applied.options)).map(({ action }) => action),
				).toEqual(["create", "create", "create", "create"])
				expect(applied.reads).toEqual(onceEach)
				expect(applied.writes).toMatchObject(expected(6).map(({ configuration }) => configuration))

				yield* bump(6)
				const later = observe()
				expect(
					rows(yield* apply(files, ["--yes"], later.options)).map(({ action }) => action),
				).toEqual(["update", "unchanged", "update", "unchanged"])
				expect(later.reads).toEqual(onceEach)
				expect(later.writes).toMatchObject([{ agent: pin(a, 7) }, { agent: pin(a, 7) }])
			}),
		),
	))

it("applies a selected Agent ID at its new version in one pass", () =>
	Effect.runPromise(
		testProject(({ apply, write, run }) =>
			Effect.gen(function* () {
				yield* write(cloud, "name: Cloud\n")
				yield* write(reporter, agentSource("Reporter"))
				const id = idOf(rows(yield* apply([reporter, cloud])), reporter)
				yield* write(report, reportSource("Report", id))
				const existing = idOf(rows(yield* apply([report])), report)
				yield* write(reporter, agentSource("Updated reporter"))
				expect(
					rows(yield* apply([report], ["--dry-run"])).find((row) => row.file === `./${report}`)
						?.action,
				).toBe("unchanged")
				const other = "automations/second.yaml"
				yield* write(other, reportSource("Second", id))
				const paths = [report, other, reporter]
				const preview = rows(yield* apply(paths, ["--dry-run"]))
				expect(preview.find((row) => row.file === `./${report}`)).toMatchObject({
					action: "update",
					changes: { agent: { to: { id, version: 2 } } },
				})
				expect(preview.find((row) => row.file === `./${other}`)).toMatchObject({
					action: "create",
					configuration: { agent: { id, version: 2 } },
				})
				const applied = rows(yield* apply(paths))
				for (const automation of [existing, idOf(applied, other)]) {
					const live = yield* run(["automations", "retrieve", "--automation-id", automation])
					expect(JSON.parse(live.stdout)).toMatchObject({ agent: { id, version: 2 } })
				}
				expect(
					rows(yield* apply(paths, ["--dry-run"])).every((row) => row.action === "unchanged"),
				).toBe(true)
			}),
		),
	))

it("replays a literal Agent ID create before following a newer selected version", () =>
	Effect.runPromise(
		testProject(({ apply, write, run, readLock }) =>
			Effect.gen(function* () {
				yield* write(cloud, "name: Cloud\n")
				yield* write(reporter, agentSource("Reporter"))
				const id = idOf(rows(yield* apply([reporter, cloud])), reporter)
				yield* write(report, reportSource("Report", id))
				const paths = [report, reporter]
				let created: string | undefined
				const lost = yield* apply(paths, ["--yes"], {
					interceptFetch: async (next, request) => {
						const response = await next(request)
						if (request.method === "POST" && new URL(request.url).pathname === "/v1/automations") {
							const result: Automation = await response.json()
							created = result.id
							throw new Error("Lost create response")
						}
						return response
					},
				})
				expect(lost.exitCode).toBe(RETRY_EXIT_CODE)
				expect((yield* readLock).pending_creates?.[`./${report}`]).toMatchObject({
					dependencies: { agent: { id, version: 1 } },
				})
				yield* write(reporter, agentSource("Advanced"))
				const saved = idOf(rows(yield* apply(paths)), report)
				expect(saved).toBe(created)
				const live = yield* run(["automations", "retrieve", "--automation-id", saved])
				expect(JSON.parse(live.stdout)).toMatchObject({ agent: { id, version: 2 } })
				expect(rows(yield* apply(paths)).every((row) => row.action === "unchanged")).toBe(true)
			}),
		),
	))

it("pins a literal agent before applying an environment referenced by path", () =>
	Effect.runPromise(
		testProject(({ apply, write }) =>
			Effect.gen(function* () {
				yield* write(reporter, agentSource("Reporter"))
				const agentId = idOf(rows(yield* apply([reporter])), reporter)
				yield* write(cloud, "name: Cloud\n")
				yield* write(report, reportSource("Report", agentId))
				expect(rows(yield* apply([report], ["--dry-run"])).at(-1)).toMatchObject({
					action: "create",
					configuration: {
						agent: { type: "agent", id: agentId, version: 1 },
						environment_id: "../environments/cloud.yaml",
					},
				})
				let sent: unknown
				const applied = rows(
					yield* apply([report], ["--yes"], {
						interceptFetch: async (next, request) => {
							const path = new URL(request.url).pathname
							if (request.method === "POST" && path === "/v1/environments") {
								const headers = new Headers(request.headers)
								headers.delete("content-length")
								headers.delete("idempotency-key")
								headers.set("content-type", "application/json")
								const advanced = await next(
									new Request(new URL(`/v1/agents/${agentId}`, request.url), {
										method: "POST",
										headers,
										body: JSON.stringify({ version: 1, name: "Changed during apply" }),
									}),
								)
								expect(advanced.status).toBe(200)
							}
							if (request.method === "POST" && path === "/v1/automations") {
								sent = await request.clone().json()
							}
							return next(request)
						},
					}),
				)
				expect(applied.map(({ action }) => action)).toEqual(["create", "create"])
				expect(sent).toMatchObject({
					agent: { type: "agent", id: agentId, version: 1 },
					environment_id: idOf(applied, cloud),
				})
			}),
		),
	))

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

it("names each Agent whose model retires, in the plan and when it applies, and still applies", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, file, fs, write } = project
				yield* standardProject(project)
				const asked: Array<string> = []
				const answering = (retirement: Readonly<Record<string, string | boolean>> | null) => ({
					interceptFetch: async (
						next: (request: Request) => Promise<Response>,
						request: Request,
					) => {
						const { pathname } = new URL(request.url)
						if (!pathname.startsWith("/v1/models/")) {
							return next(request)
						}
						const id = decodeURIComponent(pathname.slice("/v1/models/".length))
						asked.push(id)
						return retirement === null
							? Response.json({ type: "error" }, { status: 400 })
							: Response.json({ type: "model", id, ...retirement })
					},
				})
				const dated = { retires_on: "2027-03-14", replaced_by: "gpt-6" }
				const planned = yield* apply(
					[reporter, cloud],
					["--dry-run"],
					answering({ ...dated, usable: true }),
				)
				expect(planned.exitCode).toBe(0)
				expect(planned.stderr.trim()).toBe(
					`./${reporter}: ${model} retires on 2027-03-14. Use gpt-6 instead.`,
				)
				expect(asked).toEqual([model])

				const retired = answering({ ...dated, usable: false, unusable_reason: "model_retired" })
				const refusal = `./${reporter}: ${model} retired on 2027-03-14 and is refused now. Use gpt-6 instead.`
				const refused = yield* apply([reporter, cloud], ["--yes"], retired)
				expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
				expect(refused.stderr.trim()).toBe(`Error: ${refusal}`)
				expect(yield* fs.exists(file("checkfu-lock.json"))).toBe(false)

				rows(yield* apply([reporter, cloud], ["--yes"], answering({ usable: true })))
				yield* write(reporter, `${agentSource("Reporter")}description: Same model\n`)
				const kept = yield* apply([reporter], ["--yes"], retired)
				expect(kept.exitCode, kept.stderr).toBe(0)
				expect(kept.stderr.trim()).toBe(refusal)

				yield* write(reporter, agentSource("Renamed"))
				expect(rows(yield* apply([reporter], ["--yes"], answering(null)))[0]).toMatchObject({
					action: "update",
				})
			}),
		),
	))

const atAutomationCapacity = () =>
	Response.json(
		{
			type: "error",
			error: {
				type: "rate_limit_error",
				code: "automation_capacity_reached",
				message: "At capacity.",
			},
			request_id: "req_test",
		},
		{ status: 429 },
	)

it("releases capacity from an approved archive and retries creation with the same key", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, fs, file } = project
				yield* standardProject(project)
				const oldId = idOf(rows(yield* apply([report])), report)
				yield* fs.remove(file(report))
				const replacement = "automations/replacement.yaml"
				yield* write(replacement, reportSource("Replacement"))
				const writes: Array<string> = []
				const keys: Array<string | null> = []
				const applied = yield* apply(["automations"], ["--yes", "--prune"], {
					interceptFetch: async (next, request) => {
						const endpoint = new URL(request.url).pathname
						if (request.method === "POST") {
							writes.push(endpoint)
							if (endpoint === "/v1/automations") {
								keys.push(request.headers.get("Idempotency-Key"))
								if (keys.length < 3) {
									return atAutomationCapacity()
								}
							}
						}
						return next(request)
					},
				})
				expect(rows(applied).slice(-2)).toEqual([
					expect.objectContaining({ file: `./${replacement}`, action: "create" }),
					{ file: `./${report}`, action: "archive", id: oldId },
				])
				expect(writes).toEqual([
					"/v1/automations",
					`/v1/automations/${oldId}/archive`,
					"/v1/automations",
					"/v1/automations",
				])
				expect(keys).toHaveLength(3)
				expect(new Set(keys).size).toBe(1)
			}),
		),
	))

it("keeps an automation active when capacity is full and another create receipt is pending", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, fs, file, readLock, run } = project
				const copied = "automations/z-copy.yaml"
				yield* standardProject(project)
				rows(yield* apply([reporter, cloud]))
				const lost = yield* apply([report], ["--yes"], {
					interceptFetch: async (next, request) => {
						const response = await next(request)
						if (request.method === "POST" && new URL(request.url).pathname === "/v1/automations") {
							expect(response.status).toBe(201)
							throw new Error("Lost create response")
						}
						return response
					},
				})
				expect(lost.exitCode).toBe(RETRY_EXIT_CODE)
				const pending = (yield* readLock).pending_creates?.[`./${report}`]
				if (pending?.kind !== "automation") {
					throw new Error("The lock did not retain the pending automation create")
				}
				const id = idOf(rows(yield* apply([report])), report)
				const settled = yield* readLock
				yield* fs.rename(file(report), file(copied))
				yield* write("automations/a-new.yaml", reportSource("New report"))
				const lock = formatProjectLockfile({
					...settled,
					pending_creates: { [`./${copied}`]: pending },
				})
				yield* fs.writeFileString(file("checkfu-lock.json"), lock)
				const posts: Array<string> = []
				const applied = yield* apply(["automations"], ["--yes", "--prune"], {
					interceptFetch: (next, request) => {
						if (request.method !== "POST") {
							return next(request)
						}
						const endpoint = new URL(request.url).pathname
						posts.push(endpoint)
						return endpoint === "/v1/automations"
							? Promise.resolve(atAutomationCapacity())
							: next(request)
					},
				})
				expect(applied.exitCode).toBe(USAGE_EXIT_CODE)
				expect(applied.stderr).toContain(`Confirm the pending create for ./${copied}`)
				expect(posts).toEqual(["/v1/automations"])
				expect(yield* fs.readFileString(file("checkfu-lock.json"))).toBe(lock)
				const live = yield* run(["automations", "retrieve", "--automation-id", id])
				expect(JSON.parse(live.stdout)).toMatchObject({ id, archived_at: null })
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
				yield* standardProject(project)
				yield* write(
					report,
					reportSource("Morning report") + "vault_ids: [../vaults/shared.yaml]\n",
				)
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
						rows(yield* apply([report], ["--dry-run", ...force], { interceptFetch })),
					).toContainEqual(expect.objectContaining({ file: key, action: "blocked", id }))
					const result = yield* apply([report], ["--yes", ...force], { interceptFetch })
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
					interceptFetch: async (next, request) =>
						request.method === "GET"
							? next(request)
							: Response.json(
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
	{ source: report, group: "automations", guard: { revision: 1 }, patch: { revision: 1 } },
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

it("blocks pruning IDs used by retained automations, including outside a selected scope", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, fs, file } = project
				yield* standardProject(project)
				const dependencies = rows(yield* apply([reporter, cloud]))
				yield* write(
					report,
					reportSource(
						"By ID",
						`{type: agent, id: ${idOf(dependencies, reporter)}, version: 1}`,
						idOf(dependencies, cloud),
					),
				)
				const automation = rows(yield* apply([report]))
				yield* fs.remove(file(reporter))
				yield* fs.remove(file(cloud))
				const full = rows(yield* apply([], ["--dry-run", "--prune"]))
				expect(full.filter(({ action }) => action === "blocked").map(({ file }) => file)).toEqual([
					`./${reporter}`,
					`./${cloud}`,
				])
				const scoped = yield* apply(["agents"], ["--yes", "--force", "--prune"], {
					interceptFetch: (next, request) => {
						expect(request.method).toBe("GET")
						return next(request)
					},
				})
				expect(scoped.exitCode).toBe(USAGE_EXIT_CODE)
				expect(scoped.stderr).toContain(`./${reporter}: Automation dependencies in ./${report}`)
				yield* fs.remove(file(report))
				expect(rows(yield* apply([], ["--yes", "--prune"]))[0]).toEqual({
					file: `./${report}`,
					action: "archive",
					id: idOf(automation, report),
				})
			}),
		),
	))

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
					const readsModel = (request: Request) =>
						request.method === "GET" && new URL(request.url).pathname.startsWith("/v1/models/")
					let id: string | undefined
					const interrupted = yield* apply([source], ["--yes"], {
						interceptFetch: async (next, request) => {
							const created = await next(request)
							if (request.method === "GET") {
								return created
							}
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
							if (!readsModel(request)) {
								methods.push(`${request.method} ${new URL(request.url).pathname}`)
							}
							const response = await next(request)
							if (request.method === "POST") {
								expect(response.status).toBe(201)
							}
							return response
						},
					})
					expect(methods).toEqual([
						"GET /v1/auth/verify",
						`POST /v1/${group}`,
						`GET /v1/${group}/${id}`,
					])
					expect(replayed.exitCode).toBe(replayExitCode)
					const saved = yield* readLock
					expect(saved).not.toHaveProperty("pending_creates")
					expect(saved).toMatchObject({ resources: { [`./${source}`]: { id } } })
				}),
			),
		),
)

it.each(["project path", "literal ID"])(
	"replays the saved automation references for a $0",
	(reference) =>
		Effect.runPromise(
			testProject((project) =>
				Effect.gen(function* () {
					const { apply, write, readLock, run, fs, file } = project
					yield* standardProject(project)
					const dependencies = rows(yield* apply([reporter, cloud]))
					const agent = idOf(dependencies, reporter)
					const environment = idOf(dependencies, cloud)
					const relative = reference === "project path"
					const agentReference = relative ? "../agents/reporter.yaml" : agent
					const environmentReference = relative ? "../environments/cloud.yaml" : environment
					const source = reportSource("Morning report", agentReference, environmentReference)
					yield* write(report, source)
					const byVersion = (version: number) => ({ agent: { id: agent, version } })
					const fresh = rows(yield* apply([report], ["--dry-run"])).at(-1)
					expect(fresh).toMatchObject({
						action: "create",
						configuration: { agent: { type: "agent", id: agent, version: 1 } },
					})
					expect(fresh).not.toHaveProperty("recovery")

					let id: string | undefined
					let originalKey: string | null = null
					let originalBody: unknown
					const interrupted = yield* apply([report], ["--yes"], {
						interceptFetch: async (next, request) => {
							if (request.method !== "POST") {
								return next(request)
							}
							originalKey = request.headers.get("idempotency-key")
							originalBody = await request.clone().json()
							const created = await next(request)
							expect(created.status).toBe(201)
							id = ((await created.json()) as { id: string }).id
							throw new Error("Connection lost after commit.")
						},
					})
					expect(id).toBeDefined()
					expect(originalKey).toBeTypeOf("string")
					expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
					const locked = yield* readLock
					const lockPath = "checkfu-lock.json"
					const readLockBytes = fs.readFileString(file(lockPath))
					const originalLock = yield* readLockBytes
					expect(locked).toMatchObject({
						pending_creates: {
							[`./${report}`]: {
								dependencies: {
									agent: { id: agent, version: 1, ...(relative ? { path: `./${reporter}` } : {}) },
									environment_id: { id: environment, ...(relative ? { path: `./${cloud}` } : {}) },
								},
							},
						},
					})
					const unchanged = rows(yield* apply([report], ["--dry-run"])).at(-1)
					expect(unchanged).toMatchObject({
						file: `./${report}`,
						action: "create",
						configuration: { agent: agentReference },
						recovery: { replay: byVersion(1) },
					})
					expect(unchanged).not.toHaveProperty("recovery.reconcile_if_needed")
					expect(yield* readLockBytes).toBe(originalLock)

					if (relative) {
						const resources = Object.fromEntries(
							Object.entries(locked.resources).filter(([key]) => key !== `./${reporter}`),
						)
						const deferredLock = formatProjectLockfile({ ...locked, resources })
						yield* write(lockPath, deferredLock)
						expect(rows(yield* apply([report], ["--dry-run"])).at(-1)).toMatchObject({
							action: "create",
							recovery: {
								replay: byVersion(1),
								reconcile_if_needed: { agent: { reference: agentReference, deferred: true } },
							},
						})
						expect(yield* readLockBytes).toBe(deferredLock)
						yield* write(lockPath, originalLock)
					}

					yield* write(
						report,
						reportSource("Changed definition", agentReference, environmentReference),
					)
					const blocked = rows(yield* apply([report], ["--dry-run"])).at(-1)
					expect(blocked).toMatchObject({ action: "blocked" })
					expect(blocked).not.toHaveProperty("recovery")
					expect(yield* readLockBytes).toBe(originalLock)
					yield* write(report, source)

					yield* write(reporter, agentSource("New agent version"))
					expect(rows(yield* apply([reporter]))[0]?.action).toBe("update")
					const beforePreview = yield* readLockBytes
					const trace: Array<string> = []
					const observe: CliRunOptions["interceptFetch"] = (next, request) => {
						trace.push(`${request.method} ${new URL(request.url).pathname}`)
						return next(request)
					}
					const preview = yield* apply([report], ["--dry-run"], { interceptFetch: observe })
					const planned = rows(preview)
					expect(planned.at(-1)).toMatchObject({
						action: "create",
						configuration: { agent: agentReference },
						recovery: { replay: byVersion(1), reconcile_if_needed: byVersion(2) },
					})
					expect(preview.stdout).not.toContain(originalKey ?? "")
					expect(yield* readLockBytes).toBe(beforePreview)
					const dryRunReads = trace.splice(0)
					expect(dryRunReads.every((call) => call.startsWith("GET "))).toBe(true)
					expect(dryRunReads.filter((call) => call === `GET /v1/agents/${agent}`)).toHaveLength(1)
					expect(dryRunReads).not.toContain(`GET /v1/automations/${id}`)

					let details = ""
					const interactive = yield* apply([report], [], {
						stdinIsTerminal: true,
						stdoutIsTerminal: true,
						terminalInputs: ["down", "return", "return"].map((name) => ({
							input: Option.none(),
							key: { name, ctrl: false, meta: false, shift: false },
						})),
						onStdoutChunk: (chunk) =>
							Effect.sync(() => {
								details += chunk
							}),
						interceptFetch: observe,
					})
					expect(interactive.exitCode).toBe(0)
					expect(interactive.stderr).toContain("Cancelled. Nothing was applied.")
					expect(JSON.parse(details)).toEqual(planned)
					expect(trace).toEqual(dryRunReads)
					expect(yield* readLockBytes).toBe(beforePreview)

					const writes: Array<string> = []
					expect(
						idOf(
							rows(
								yield* apply([report], ["--yes"], {
									interceptFetch: async (next, request) => {
										if (request.method === "POST") {
											const pathname = new URL(request.url).pathname
											writes.push(pathname)
											if (pathname === "/v1/automations") {
												expect(request.headers.get("idempotency-key")).toBe(originalKey)
												expect(await request.clone().json()).toEqual(originalBody)
											} else if (pathname === `/v1/automations/${id}`) {
												expect(await request.clone().json()).toMatchObject(byVersion(2))
											}
										}
										return next(request)
									},
								}),
							),
							report,
						),
					).toBe(id)
					expect(writes).toEqual(["/v1/automations", `/v1/automations/${id}`])
					const current = yield* run(["automations", "retrieve", "--automation-id", id ?? ""])
					expect(JSON.parse(current.stdout)).toMatchObject({ agent: { id: agent, version: 2 } })
					expect(yield* readLock).not.toHaveProperty("pending_creates")
					expect(rows(yield* apply([])).every(({ action }) => action === "unchanged")).toBe(true)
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
					interceptFetch: (next, request) =>
						request.method === "GET"
							? next(request)
							: Promise.reject(new Error("Connection lost before send.")),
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
				expect(rows(yield* run(["apply", "--dry-run", file(nested)]))[0]).toMatchObject({
					file: `./${reporter}`,
					action: "unchanged",
					id: idOf(nestedRows, reporter),
				})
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

it("blocks pruning a dependency used by an on-demand automation outside the project", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, file, run, fs } = project
				yield* standardProject(project)
				const dependencies = rows(yield* apply([reporter, cloud]))
				const agent = idOf(dependencies, reporter)
				const environment = idOf(dependencies, cloud)
				const created = yield* run([
					"automations",
					"create",
					"--idempotency-key",
					"external-on-demand",
					"--name",
					"Separate",
					"--agent",
					agent,
					"--environment-id",
					environment,
					"--initial-event",
					JSON.stringify({
						type: "user.message",
						content: [{ type: "text", text: "Write the report." }],
					}),
				])
				expect(created.stderr).toBe("")
				expect(created.exitCode).toBe(0)
				const { id: external } = yield* Schema.decodeEffect(
					Schema.fromJsonString(Schema.Struct({ id: Schema.String, schedule: Schema.Null })),
				)(created.stdout)
				yield* fs.remove(file(reporter))
				yield* fs.remove(file(cloud))
				const cursors: Array<string | null> = []
				const rejected = yield* apply([reporter, cloud], ["--yes", "--prune"], {
					interceptFetch: (next, request) => {
						expect(request.method).toBe("GET")
						const url = new URL(request.url)
						if (url.pathname !== "/v1/automations") {
							return next(request)
						}
						const cursor = url.searchParams.get("page")
						cursors.push(cursor)
						if (cursor === null) {
							return Promise.resolve(Response.json({ data: [], next_page: "1:fixture" }))
						}
						url.searchParams.delete("page")
						return next(new Request(url, { headers: request.headers }))
					},
				})
				expect(cursors).toEqual([null, "1:fixture"])
				expect(rejected.exitCode).toBe(USAGE_EXIT_CODE)
				expect(rejected.stderr).toContain(
					`./${reporter}, ./${cloud}: Automation dependencies in ${external}`,
				)

				let listings = 0
				const late = yield* apply([reporter], ["--yes", "--prune"], {
					interceptFetch: async (next, request) => {
						if (new URL(request.url).pathname === "/v1/automations") {
							listings++
							return Response.json({ data: [], next_page: null })
						}
						const response = await next(request)
						if (request.method === "POST") {
							expect(request.url).toContain("/archive")
							expect(response.status).toBe(409)
						}
						return response
					},
				})
				expect(listings).toBe(1)
				expect(late.exitCode).toBe(CONFLICT_EXIT_CODE)
				expect(late.stderr).toContain(`Automation ${external} still references this resource`)
			}),
		),
	))

it("clears a pending create only when a not-found response identifies admission rejection", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, readLock } = project
				yield* standardProject(project)
				const dependencies = rows(yield* apply([reporter, cloud]))
				const agent = idOf(dependencies, reporter)
				yield* write(report, reportSource("Report", agent, "missing-environment"))
				const interrupted = yield* apply([report], ["--yes"], {
					interceptFetch: (next, request) =>
						request.method === "POST"
							? Promise.reject(new Error("Connection lost before send."))
							: next(request),
				})
				expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
				expect(yield* readLock).toHaveProperty("pending_creates")

				const ambiguous = yield* apply([report], ["--yes"], {
					interceptFetch: (next, request) =>
						request.method !== "POST"
							? next(request)
							: Promise.resolve(
									Response.json(
										{
											type: "error",
											error: { type: "not_found_error", message: "Endpoint not found." },
											request_id: "req_fixture",
										},
										{ status: 404 },
									),
								),
				})
				expect(ambiguous.exitCode).toBe(NOT_FOUND_EXIT_CODE)
				expect(yield* readLock).toHaveProperty("pending_creates")

				const rejected = yield* apply([report])
				expect(rejected.exitCode).toBe(NOT_FOUND_EXIT_CODE)
				expect(rejected.stderr).toContain("Environment does not exist")
				expect(yield* readLock).not.toHaveProperty("pending_creates")

				yield* write(report, reportSource("Report", agent, idOf(dependencies, cloud)))
				expect(rows(yield* apply([report]))[0]?.action).toBe("create")
			}),
		),
	))

it.each([true, false])(
	"blocks scoped pruning of literal IDs in a pending create (environment path: %s)",
	(usePath) =>
		Effect.runPromise(
			testProject((project) =>
				Effect.gen(function* () {
					const { apply, write, fs, file, readLock } = project
					yield* standardProject(project)
					const dependencies = rows(yield* apply([reporter, cloud]))
					const agent = idOf(dependencies, reporter)
					const environment = idOf(dependencies, cloud)
					yield* write(
						report,
						reportSource("Report", agent, usePath ? "../environments/cloud.yaml" : environment),
					)
					const interrupted = yield* apply([report], ["--yes"], {
						interceptFetch: (next, request) =>
							request.method === "POST"
								? Promise.reject(new Error("Connection lost before send."))
								: next(request),
					})
					expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
					expect(yield* readLock).toMatchObject({
						pending_creates: {
							[`./${report}`]: {
								dependencies: {
									agent: { id: agent },
									environment_id: { id: environment },
								},
							},
						},
					})
					yield* fs.remove(file(reporter))
					const refused = yield* apply([reporter], ["--yes", "--prune"])
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain(`Automation dependencies in ./${report}`)
					yield* write(reporter, agentSource("Reporter"))
					expect(rows(yield* apply([report])).at(-1)?.action).toBe("create")
				}),
			),
		),
)

it("rechecks an unchanged dependency immediately before using it", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, readLock } = project
				yield* standardProject(project)
				const environment = idOf(rows(yield* apply([reporter, cloud])), cloud)
				const endpoint = `/v1/environments/${environment}`
				let reads = 0
				const result = yield* apply([report], ["--yes"], {
					interceptFetch: async (next, request) => {
						expect(request.method).toBe("GET")
						if (new URL(request.url).pathname === endpoint && ++reads === 2) {
							const headers = new Headers(request.headers)
							headers.set("content-type", "application/json")
							const updated = await next(
								new Request(new URL(endpoint, request.url), {
									method: "POST",
									headers,
									body: JSON.stringify({ version: 1, name: "Changed during approval" }),
								}),
							)
							expect(updated.status).toBe(200)
						}
						return next(request)
					},
				})
				expect(reads).toBe(2)
				expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
				expect(result.stderr).toContain(`./${cloud}: the resource changed after planning`)
				expect(yield* readLock).not.toHaveProperty("pending_creates")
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

it("clears a pending create after replay definitively rejects its schedule", () =>
	Effect.runPromise(
		testProject((project) =>
			Effect.gen(function* () {
				const { apply, write, readLock } = project
				yield* standardProject(project)
				expect(rows(yield* apply([reporter, cloud]))).toHaveLength(2)
				yield* write(report, pastSchedule(reportSource("Report")))
				const lost = yield* apply([report], ["--yes"], {
					interceptFetch: async (next, request) => {
						if (request.method !== "POST") {
							return next(request)
						}
						expect((await next(request)).status).toBe(400)
						throw new Error("Connection lost before reading the rejection.")
					},
				})
				expect(lost.exitCode).toBe(RETRY_EXIT_CODE)
				expect(yield* readLock).toHaveProperty("pending_creates")
				const rejected = yield* apply([report])
				expect(rejected.exitCode).toBe(1)
				expect(rejected.stderr).toContain("is in the past")
				expect(yield* readLock).not.toHaveProperty("pending_creates")
				yield* write(report, reportSource("Report"))
				expect(rows(yield* apply([report])).at(-1)?.action).toBe("create")
			}),
		),
	))

// A server older than fallbacks refuses a field it does not know.
it("sends no fallbacks for an Agent that has none", () =>
	Effect.runPromise(
		testProject(({ apply, write }) =>
			Effect.gen(function* () {
				const source = `name: Reporter\nmodel:\n  id: ${model}\n`
				const sent: Array<unknown> = []
				const recorded: CliRunOptions = {
					interceptFetch: async (next, request) => {
						if (
							/^\/v1\/agents\/[^/]+$/u.test(new URL(request.url).pathname) &&
							request.method !== "GET"
						) {
							sent.push(((await request.clone().json()) as { readonly model?: unknown }).model)
						}
						return next(request)
					},
				}
				yield* write(reporter, source)
				rows(yield* apply([reporter]))
				yield* write(reporter, `${source}  effort: high\n`)
				rows(yield* apply([reporter], ["--yes"], recorded))
				yield* write(reporter, `${source}  fallbacks:\n    - id: ${model}\n`)
				rows(yield* apply([reporter], ["--yes"], recorded))
				yield* write(reporter, source)
				rows(yield* apply([reporter], ["--yes"], recorded))
				expect(sent).toEqual([
					{ id: model, effort: "high" },
					{ id: model, effort: null, fallbacks: [{ id: model }] },
					{ id: model, effort: null, fallbacks: [] },
				])
			}),
		),
	))
