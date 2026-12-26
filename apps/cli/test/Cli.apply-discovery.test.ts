import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import { USAGE_EXIT_CODE } from "../src/Errors.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"

interface Row {
	readonly file: string
	readonly action: string
	readonly id?: string
	readonly reason?: string
}

const agent = (name: string) => `name: ${name}\nmodel: fixture-model\n`
const automation = "name: Report\nstart: end\nnodes:\n  end: { type: end, result: done }\n"

const project = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const root = yield* fs.makeTempDirectoryScoped()
	const at = (file: string) => path.join(root, file)
	const lock = at("checkfu-lock.json")
	const cli = yield* makeTestServer().pipe(
		Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture-model"),
	)
	const run = (paths: ReadonlyArray<string>, ...flags: ReadonlyArray<string>) =>
		cli.run(["apply", "--lock-file", lock, ...flags, ...paths.map(at)], {
			fileSystem: NodeFileSystem.layer,
		})
	const rows = (paths: ReadonlyArray<string>, ...flags: ReadonlyArray<string>) =>
		Effect.map(run(paths, ...flags), (result) => {
			expect(result.exitCode, result.stderr).toBe(0)
			return { ...result, rows: JSON.parse(result.stdout) as ReadonlyArray<Row> }
		})
	return {
		fs,
		at,
		lock,
		run,
		rows,
		write: (files: Readonly<Record<string, string>>) =>
			Effect.forEach(Object.entries(files), ([file, text]) =>
				fs
					.makeDirectory(path.dirname(at(file)), { recursive: true })
					.pipe(Effect.andThen(fs.writeFileString(at(file), text))),
			),
		liveAgents: Effect.map(cli.run(["agents", "list"]), ({ stdout }) =>
			(JSON.parse(stdout) as { readonly data: ReadonlyArray<{ readonly name: string }> }).data
				.map(({ name }) => name)
				.toSorted(),
		),
	}
})

type Project = Effect.Success<typeof project>

const inProject = <E>(body: (files: Project) => Effect.Effect<void, E>) =>
	Effect.runPromise(
		Effect.scoped(
			project.pipe(
				Effect.flatMap(body),
				Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer)),
			),
		),
	)

const planned = (rows: ReadonlyArray<Row>) =>
	rows.map(({ action, file }) => `${action} ${file}`).toSorted()

it("plans what it planned before for files beside their folder, a type field and a filename prefix", () =>
	inProject(({ write, rows }) =>
		Effect.gen(function* () {
			yield* write({
				"agents/direct.yaml": agent("Direct"),
				"team/environments/cloud.yaml": "name: Cloud\n",
				"config/typed.yaml": `type: agent\n${agent("Typed")}`,
				"config/agent-prefix.yaml": agent("Prefix"),
				"automations/shared/agent-helper.yaml": agent("Helper"),
				"automations/report.yaml": automation,
				"README.md": "# Our agents\n",
				"agents/README.md": "# Notes\n",
				"docs/guide.md": "---\nname: Guide\ndescription: How we work\n---\nText\n",
				"docs/data.yaml": "name: Data\n",
				"web/package.json": '{"name": "web", "version": "1.0.0"}',
				"agents/evals/case.yaml": "input: hello\n",
				"node_modules/pkg/agents/x.yaml": agent("Package"),
				".hidden/agents/x.yaml": agent("Hidden"),
			})
			const first = yield* rows(["."], "--yes")
			expect(first.stderr).toBe("")
			expect(planned(first.rows)).toEqual([
				"create ./agents/direct.yaml",
				"create ./automations/report.yaml",
				"create ./automations/shared/agent-helper.yaml",
				"create ./config/agent-prefix.yaml",
				"create ./config/typed.yaml",
				"create ./team/environments/cloud.yaml",
			])
			const again = yield* rows(["."], "--yes")
			expect(new Set(again.rows.map(({ action }) => action))).toEqual(new Set(["unchanged"]))
		}),
	))

it("reads files at any depth by the nearest named folder, and nothing inside a Skill", () =>
	inProject(({ write, rows }) =>
		Effect.gen(function* () {
			yield* write({
				"agents/team/support/deep.yaml": agent("Deep"),
				"agents/team/environments/eu/cloud.yaml": "name: Cloud\n",
				"automations/daily/report.yaml": automation,
				"skills/triage/SKILL.md": "---\nname: triage\ndescription: Sort\n---\nSort them.\n",
				"skills/triage/agents/reviewer.yaml": agent("Reviewer"),
				"agents/team/skill/SKILL.md": "---\nname: other\ndescription: Other\n---\nOther.\n",
				"agents/team/skill/extra/helper.yaml": agent("Helper"),
			})
			const applied = yield* rows(["."], "--yes")
			expect(applied.stderr).toBe("")
			expect(planned(applied.rows)).toEqual([
				"create ./agents/team/environments/eu/cloud.yaml",
				"create ./agents/team/support/deep.yaml",
				"create ./automations/daily/report.yaml",
			])
		}),
	))

it("names the skipped files that were probably meant as resources", () =>
	inProject(({ write, rows }) =>
		Effect.gen(function* () {
			yield* write({
				"agents/direct.yaml": agent("Direct"),
				"agent/helper.md": `---\n${agent("Helper")}---\nHelp.\n`,
				"environment/cloud.yaml": "name: Cloud\n",
				"people/writer.json": JSON.stringify({ name: "Writer", model: "fixture-model" }),
				"docs/data.yaml": "name: Data\n",
				"README.md": "# Notes\n",
			})
			const { stderr, rows: found } = yield* rows(["."], "--dry-run")
			expect(planned(found)).toEqual(["create ./agents/direct.yaml"])
			expect(stderr).toContain(
				"Skipped ./agent/helper.md, ./environment/cloud.yaml, ./people/writer.json: ",
			)
			expect(stderr.trim().split("\n")).toHaveLength(1)
		}),
	))

it("does not prune a resource whose file may only have moved to a folder that names no kind", () =>
	inProject(({ fs, at, lock, write, run, rows, liveAgents }) =>
		Effect.gen(function* () {
			yield* write({
				"agents/support.yaml": agent("Support"),
				"environments/cloud.yaml": "name: Cloud\n",
				"notes/plan.yaml": "title: Plan\n",
			})
			const created = (yield* rows(["."], "--yes")).rows
			yield* fs.rename(at("agents"), at("people"))
			yield* fs.rename(at("people/support.yaml"), at("people/helper.yaml"))
			yield* fs.makeDirectory(at("places"))
			yield* fs.rename(at("environments/cloud.yaml"), at("places/eu.yaml"))

			const before = yield* fs.readFileString(lock)
			const refused = yield* run(["."], "--yes", "--prune")
			expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain("./agents/support.yaml: The file is missing, but")
			expect(refused.stderr).toContain(
				'rename the key "./agents/support.yaml" to "./people/helper.yaml" in checkfu-lock.json',
			)
			expect(refused.stderr).toContain(
				'rename the key "./environments/cloud.yaml" to "./places/eu.yaml" in checkfu-lock.json',
			)
			expect(planned((yield* rows(["."], "--dry-run", "--prune")).rows)).toEqual([
				"blocked ./agents/support.yaml",
				"blocked ./environments/cloud.yaml",
			])
			expect((yield* run(["."], "--yes", "--prune", "--force")).exitCode).toBe(USAGE_EXIT_CODE)
			expect(yield* fs.readFileString(lock)).toBe(before)
			expect(yield* liveAgents).toEqual(["Support"])

			yield* fs.writeFileString(
				lock,
				before
					.replace("./agents/support.yaml", "./people/helper.yaml")
					.replace("./environments/cloud.yaml", "./places/eu.yaml"),
			)
			const kept = (yield* rows(["."], "--yes", "--prune")).rows
			expect(planned(kept)).toEqual([
				"unchanged ./people/helper.yaml",
				"unchanged ./places/eu.yaml",
			])
			expect(new Set(kept.map(({ id }) => id))).toEqual(new Set(created.map(({ id }) => id)))
		}),
	))

it("does not prune a tracked file that was renamed in, or moved into, a Skill's folder", () =>
	inProject(({ fs, at, lock, write, run, rows, liveAgents }) =>
		Effect.gen(function* () {
			yield* write({
				"packages/bot/agents/a.yaml": agent("Bot"),
				"agents/reviewer.yaml": agent("Reviewer"),
				"skills/triage/SKILL.md": "---\nname: triage\ndescription: Sort\n---\nSort them.\n",
			})
			yield* rows(["."], "--yes")
			yield* write({ "packages/bot/SKILL.md": "---\nname: bot\ndescription: Bot\n---\nBot.\n" })
			const tracked = yield* rows(["."], "--dry-run", "--prune")
			expect(tracked.stderr).toBe("")
			expect(new Set(tracked.rows.map(({ action }) => action))).toEqual(new Set(["unchanged"]))

			yield* fs.rename(at("packages/bot/agents/a.yaml"), at("packages/bot/agents/b.yaml"))
			yield* fs.makeDirectory(at("skills/triage/agents"))
			yield* fs.rename(at("agents/reviewer.yaml"), at("skills/triage/agents/reviewer.yaml"))
			const before = yield* fs.readFileString(lock)
			const refused = yield* run(["."], "--yes", "--prune")
			expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain(
				'./packages/bot/agents/a.yaml: The file is missing, but apply skipped ./packages/bot/agents/b.yaml, ./skills/triage/agents/reviewer.yaml, which may be the same resource. If you moved it, rename the key "./packages/bot/agents/a.yaml" to the path it has now',
			)
			expect(refused.stderr).toContain(
				'rename the key "./agents/reviewer.yaml" to "./skills/triage/agents/reviewer.yaml"',
			)
			expect(refused.stderr).not.toContain("Skipped")
			expect(yield* fs.readFileString(lock)).toBe(before)
			expect(yield* liveAgents).toEqual(["Bot", "Reviewer"])
			expect((yield* rows(["."], "--dry-run")).stderr).toBe("")

			yield* fs.writeFileString(
				lock,
				before
					.replace("bot/agents/a.yaml", "bot/agents/b.yaml")
					.replace("./agents/reviewer.yaml", "./skills/triage/agents/reviewer.yaml"),
			)
			expect(planned((yield* rows(["."], "--yes", "--prune")).rows)).toEqual([
				"unchanged ./packages/bot/agents/b.yaml",
				"unchanged ./skills/triage/agents/reviewer.yaml",
			])
		}),
	))

it.each([
	["another folder", "agents/a.yaml", "agents/team/a.yaml", agent("Support")],
	["another name", "agents/a.yaml", "agents/b.yaml", agent("Support")],
	[
		"another folder and changed",
		"agents/a.yaml",
		"agents/team/b.yaml",
		`${agent("Support")}description: Changed\n`,
	],
])("does not prune a file that moved to %s apply reads", (_, from, to, text) =>
	inProject(({ fs, at, lock, write, run, rows, liveAgents }) =>
		Effect.gen(function* () {
			yield* write({ [from]: agent("Support"), "agents/other.yaml": agent("Other") })
			const id = (yield* rows(["."], "--yes")).rows.find(({ file }) => file === `./${from}`)?.id
			yield* fs.remove(at(from))
			yield* write({ [to]: text })
			const before = yield* fs.readFileString(lock)
			const refused = yield* run(["."], "--yes", "--prune")
			expect(refused.exitCode, refused.stdout).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain(
				`./${from}: The file is missing, but ./${to} is new and may be the same resource. If you moved it, rename the key "./${from}" to "./${to}" in checkfu-lock.json.`,
			)
			expect(planned((yield* rows(["."], "--dry-run", "--prune")).rows)).toContain(
				`blocked ./${from}`,
			)
			expect(yield* fs.readFileString(lock)).toBe(before)
			expect(yield* liveAgents).toEqual(["Other", "Support"])

			yield* fs.writeFileString(lock, before.replace(`"./${from}"`, `"./${to}"`))
			const kept = (yield* rows(["."], "--yes", "--prune")).rows
			expect(kept.find(({ file }) => file === `./${to}`)?.id).toBe(id)
			expect(yield* liveAgents).toEqual(["Other", "Support"])
		}),
	),
)

it("replaces an Agent an Automation uses by one of the same name: apply, then apply with --prune", () =>
	inProject(({ fs, at, write, run, rows, liveAgents }) =>
		Effect.gen(function* () {
			const automation = (file: string) =>
				[
					"name: Report",
					`agent: ../agents/${file}`,
					"environment_id: ../environments/cloud.yaml",
					"initial_events: [{type: user.message, content: [{type: text, text: Write.}]}]",
					"",
				].join("\n")
			yield* write({
				"agents/a.yaml": agent("Support"),
				"environments/cloud.yaml": "name: Cloud\n",
				"automations/report.yaml": automation("a.yaml"),
			})
			yield* rows(["."], "--yes")
			yield* fs.remove(at("agents/a.yaml"))
			yield* write({
				"agents/b.yaml": `${agent("Support")}description: The new one\n`,
				"automations/report.yaml": automation("b.yaml"),
			})
			const refused = yield* run(["."], "--yes", "--prune")
			expect(refused.exitCode, refused.stdout).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain(
				"If it is another resource, run `checkfu apply .` without --prune first, then with it.",
			)
			yield* rows(["."], "--yes")
			expect(planned((yield* rows(["."], "--yes", "--prune")).rows)).toContain(
				"archive ./agents/a.yaml",
			)
			expect(yield* liveAgents).toEqual(["Support"])
		}),
	))

it.each([
	[
		"memory_stores",
		"name: Notes\n",
		"memory-stores archive",
		"Archiving makes it read-only, and no new Session can mount it.",
	],
	["vaults", "display_name: Keys\n", "vaults archive", "Archiving erases its secrets."],
])(
	"names the new file of a moved resource in %s before archiving it",
	(folder, text, archive, loss) =>
		inProject(({ fs, at, lock, write, run, rows }) =>
			Effect.gen(function* () {
				const [from, to] = [`${folder}/a.yaml`, `${folder}/team/a.yaml`]
				yield* write({ [from]: text })
				const id = (yield* rows(["."], "--yes")).rows[0]?.id
				yield* fs.remove(at(from))
				yield* write({ [to]: text })
				const before = yield* fs.readFileString(lock)
				const refused = yield* run(["."], "--yes", "--prune")
				expect(refused.exitCode, refused.stdout).toBe(USAGE_EXIT_CODE)
				expect(refused.stderr).toContain(
					`./${from}: The file is missing, but ./${to} is new and may be the same resource. If you moved it, rename the key "./${from}" to "./${to}" in checkfu-lock.json. If it is another resource: --prune does not archive`,
				)
				expect(refused.stderr).toContain(archive)
				expect(refused.stderr).toContain(loss)
				expect(yield* fs.readFileString(lock)).toBe(before)
				yield* fs.writeFileString(lock, before.replace(`"./${from}"`, `"./${to}"`))
				expect((yield* rows(["."], "--yes", "--prune")).rows).toMatchObject([
					{ file: `./${to}`, action: "unchanged", id },
				])
			}),
		),
)

it("prunes one Agent beside a new one of another name, and creates a moved one without --prune", () =>
	inProject(({ fs, at, write, rows, liveAgents }) =>
		Effect.gen(function* () {
			yield* write({ "agents/a.yaml": agent("First"), "agents/b.yaml": agent("Second") })
			yield* rows(["."], "--yes")
			yield* fs.remove(at("agents/a.yaml"))
			yield* write({ "agents/c.yaml": agent("Third") })
			expect(planned((yield* rows(["."], "--yes", "--prune")).rows)).toEqual([
				"archive ./agents/a.yaml",
				"create ./agents/c.yaml",
				"unchanged ./agents/b.yaml",
			])
			yield* fs.rename(at("agents/b.yaml"), at("agents/d.yaml"))
			expect(planned((yield* rows(["."], "--yes")).rows)).toEqual([
				"create ./agents/d.yaml",
				"skipped ./agents/b.yaml",
				"unchanged ./agents/c.yaml",
			])
			expect(yield* liveAgents).toEqual(["Second", "Second", "Third"])
			expect(planned((yield* rows(["."], "--yes", "--prune")).rows)).toContain(
				"archive ./agents/b.yaml",
			)
		}),
	))

it("recognizes an Environment with a type field that was renamed and moved into a Skill's folder", () =>
	inProject(({ fs, at, write, run, rows }) =>
		Effect.gen(function* () {
			yield* write({
				"environments/cloud.yaml": "type: environment\nname: Cloud\n",
				"skills/triage/SKILL.md": "---\nname: triage\ndescription: Sort\n---\nSort them.\n",
			})
			yield* rows(["."], "--yes")
			yield* fs.rename(at("environments/cloud.yaml"), at("skills/triage/machine.yaml"))
			const refused = yield* run(["."], "--yes", "--prune")
			expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain(
				'rename the key "./environments/cloud.yaml" to "./skills/triage/machine.yaml"',
			)
		}),
	))

it("recognizes a moved Automation whose prompt is the Markdown text", () =>
	inProject(({ fs, at, write, run, rows }) =>
		Effect.gen(function* () {
			yield* write({
				"agents/support.yaml": agent("Support"),
				"environments/cloud.yaml": "name: Cloud\n",
				"automations/report.md":
					"---\nname: Report\nagent: ../agents/support.yaml\nenvironment_id: ../environments/cloud.yaml\n---\nWrite the report.\n",
			})
			yield* rows(["."], "--yes")
			yield* fs.makeDirectory(at("jobs"))
			yield* fs.rename(at("automations/report.md"), at("jobs/daily.md"))
			const refused = yield* run(["."], "--yes", "--prune")
			expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain(
				'rename the key "./automations/report.md" to "./jobs/daily.md"',
			)
		}),
	))

it("prunes an Environment in a project with Skills, and does not call a referenced file skipped", () =>
	inProject(({ fs, at, write, rows }) =>
		Effect.gen(function* () {
			yield* write({
				"agents/lead.yaml": `${agent("Lead")}subagents:\n  agents:\n    - agent_id: ../people/helper.yaml\n`,
				"people/helper.yaml": agent("Helper"),
				"environments/cloud.yaml": "name: Cloud\n",
				"skills/triage/SKILL.md": "---\nname: triage\ndescription: Sort\n---\nSort them.\n",
			})
			const first = yield* rows(["."], "--dry-run")
			expect(first.stderr).toBe("")
			expect(planned(first.rows)).toContain("create ./people/helper.yaml")
			yield* fs.remove(at("agents"), { recursive: true })
			yield* fs.remove(at("people"), { recursive: true })
			yield* rows(["."], "--yes")
			yield* fs.remove(at("environments/cloud.yaml"))
			expect(planned((yield* rows(["."], "--yes", "--prune")).rows)).toEqual([
				"archive ./environments/cloud.yaml",
			])
		}),
	))

it("prunes a file deleted beside unrelated files, and one named alone beside a lookalike", () =>
	inProject(({ fs, at, write, rows, liveAgents }) =>
		Effect.gen(function* () {
			yield* write({
				"agents/one.yaml": agent("One"),
				"agents/two.yaml": agent("Two"),
				"README.md": "# Notes\n",
				"docs/data.yaml": "name: Data\nrows: 3\n",
			})
			yield* rows(["."], "--yes")
			yield* fs.remove(at("agents/one.yaml"))
			expect(planned((yield* rows(["."], "--yes", "--prune")).rows)).toEqual([
				"archive ./agents/one.yaml",
				"unchanged ./agents/two.yaml",
			])
			yield* write({ "people/other.yaml": agent("Other") })
			yield* fs.remove(at("agents/two.yaml"))
			expect(planned((yield* rows(["agents/two.yaml"], "--yes", "--prune")).rows)).toEqual([
				"archive ./agents/two.yaml",
			])
			expect(yield* liveAgents).toEqual([])
		}),
	))

it("says once that the lock file belongs elsewhere, and how to settle its conflict markers", () =>
	inProject(({ fs, lock, write, run, rows }) =>
		Effect.gen(function* () {
			yield* write({ "agents/one.yaml": agent("One"), "agents/two.yaml": agent("Two") })
			yield* rows(["."], "--yes")
			const text = yield* fs.readFileString(lock)
			yield* fs.writeFileString(lock, text.replaceAll(/"id": "agent_[^"]+/gu, "$&_elsewhere"))
			const { stderr } = yield* run(["."], "--yes")
			expect(stderr).toContain("./agents/one.yaml, ./agents/two.yaml: This workspace has no such")
			expect(stderr.split("This workspace has no such resource")).toHaveLength(2)

			yield* fs.writeFileString(lock, `<<<<<<< HEAD\n${text}=======\n${text}>>>>>>> theirs\n`)
			const conflict = yield* run(["."], "--yes")
			expect(conflict.exitCode).toBe(USAGE_EXIT_CODE)
			expect(conflict.stderr).toContain("keep the entries of both sides, with a comma between them")
			expect(conflict.stderr).not.toContain("restore it from version control")
		}),
	))
