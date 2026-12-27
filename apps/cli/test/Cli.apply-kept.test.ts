import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import type * as Schema from "effect/Schema"
import { ProjectFilesystem } from "../src/Project/Filesystem.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions } from "./helpers/CliHarness.ts"

const reporter = "agents/reporter.yaml"
const report = "automations/report.yaml"
const cloud = "environments/cloud.yaml"

const agentSource = (name: string) => `name: ${name}\nmodel: gpt-6.2-sol\n`
const reportSource = (name: string, agent = "../agents/reporter.yaml") =>
	`name: ${name}\nagent: ${agent}\nenvironment_id: ../environments/cloud.yaml\ninitial_events: [{type: user.message, content: [{type: text, text: Write.}]}]\n`

type Body = Readonly<Record<string, Schema.Json>>

interface Row {
	readonly file: string
	readonly action: string
	readonly reason?: string
}

const fixture = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const root = yield* fs.makeTempDirectoryScoped()
	const cli = yield* makeTestServer()
	const file = (relative: string) => path.join(root, relative)
	const parsed = (args: ReadonlyArray<string>, options?: CliRunOptions) =>
		cli.run(args, options).pipe(
			Effect.map((result) => {
				expect(result.stderr).toBe("")
				expect(result.exitCode).toBe(0)
				return JSON.parse(result.stdout) as unknown
			}),
		)
	const fileSystem = ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer))
	return {
		write: (relative: string, contents: string) =>
			fs
				.makeDirectory(path.dirname(file(relative)), { recursive: true })
				.pipe(Effect.andThen(fs.writeFileString(file(relative), contents))),
		created: (args: ReadonlyArray<string>, body: Schema.Json) =>
			parsed(args, { stdin: JSON.stringify(body) }).pipe(
				Effect.map((value) => value as { readonly id: string }),
			),
		idOf: (relative: string) =>
			fs.readFileString(file("checkfu-lock.json")).pipe(
				Effect.map((text) => {
					const lock = JSON.parse(text) as {
						readonly resources: Readonly<Record<string, { readonly id: string }>>
					}
					return lock.resources[`./${relative}`]?.id ?? ""
				}),
			),
		/** The action and the reason of the Agent `agents/reporter.yaml`. */
		reporterRow: (
			paths: ReadonlyArray<string>,
			flag: "--dry-run" | "--yes" = "--dry-run",
			options?: CliRunOptions,
		) =>
			parsed(["apply", "--lock-file", file("checkfu-lock.json"), flag, ...paths.map(file)], {
				...options,
				fileSystem,
			}).pipe(
				Effect.map((value) => {
					const row = (value as ReadonlyArray<Row>).find((each) => each.file === `./${reporter}`)
					return { action: row?.action, reason: row?.reason }
				}),
			),
	}
})

type Fixture = Effect.Success<typeof fixture>
const testProject = <E>(body: (project: Fixture) => Effect.Effect<void, E>) =>
	Effect.runPromise(
		Effect.scoped(
			fixture.pipe(
				Effect.flatMap(body),
				Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer)),
			),
		),
	)

const skillFile = (text: string) => ({
	path: "SKILL.md",
	content: `---\nname: brief\ndescription: Be brief\n---\n${text}\n`,
})

it("says which newer version of a Skill or subagent an Agent file without a version does not use", () =>
	testProject(({ created, reporterRow, write }) =>
		Effect.gen(function* () {
			const { id: skill } = yield* created(["artifacts", "create"], {
				name: "brief",
				files: [skillFile("Be brief.")],
			})
			const { id: helper } = yield* created(["agents", "create"], {
				name: "Helper",
				model: "gpt-6.2-sol",
			})
			const source = (skillVersion = "", helperVersion = "", limits = "") =>
				`${agentSource("Reporter")}skills: [{type: skill, artifact_id: ${skill}${skillVersion}}]\nsubagents: {${limits}agents: [{agent_id: ${helper}${helperVersion}}]}\n`
			yield* write(reporter, source())
			yield* reporterRow([reporter], "--yes")
			expect(yield* reporterRow([reporter])).toEqual({ action: "unchanged", reason: undefined })

			yield* created(["artifacts:versions", "create", "--artifact-id", skill], {
				version: 1,
				files: [skillFile("Be very brief.")],
			})
			yield* created(["agents", "update", "--agent-id", helper], { version: 1, system: "Help." })
			const line = (id: string) =>
				`The file names no version of ${id}, so the Agent keeps version 1; the newest is 2. Write version: 2 to move it.`
			expect(yield* reporterRow([reporter])).toEqual({
				action: "unchanged",
				reason: `${line(skill)} ${line(helper)}`,
			})
			const unreadable = yield* reporterRow([reporter], "--dry-run", {
				interceptFetch: (next, request) =>
					new URL(request.url).pathname.startsWith("/v1/artifacts/")
						? Promise.resolve(
								Response.json(
									{
										type: "error",
										error: { type: "permission_error", message: "No." },
										request_id: "req_1",
									},
									{ status: 403 },
								),
							)
						: next(request),
			})
			expect(unreadable.reason).toBe(
				`The file names no version of ${skill}, so the Agent keeps version 1. ${line(helper)}`,
			)

			const limit = "max_concurrent: 2, "
			yield* write(reporter, source("", "", limit))
			const preview = yield* reporterRow([reporter])
			yield* reporterRow([reporter], "--yes")
			yield* write(reporter, source(", version: 1", ", version: 1", limit))
			expect(yield* reporterRow([reporter])).toEqual({ action: "unchanged", reason: undefined })
			expect(preview).toEqual({ action: "update", reason: `${line(skill)} ${line(helper)}` })
			yield* write(reporter, source())
			yield* reporterRow([reporter], "--yes")
			yield* write(reporter, source(", version: 1", ", version: 1"))
			expect(yield* reporterRow([reporter])).toEqual({ action: "unchanged", reason: undefined })
			yield* write(reporter, source(", version: 2"))
			expect(yield* reporterRow([reporter])).toEqual({ action: "update", reason: line(helper) })

			yield* created(["agents", "archive", "--agent-id", helper], {})
			expect((yield* reporterRow([reporter])).reason).toBe(
				`The file names no version of ${helper}, so the Agent keeps version 1; the newest is 2. It is archived.`,
			)
		}),
	))

it("keeps a Skill version by ID when another Skill is inserted before it", () =>
	testProject(({ created, reporterRow, write }) =>
		Effect.gen(function* () {
			const { id } = yield* created(["artifacts", "create"], {
				name: "brief",
				files: [skillFile("Be brief.")],
			})
			const { id: other } = yield* created(["artifacts", "create"], {
				name: "careful",
				files: [
					{
						path: "SKILL.md",
						content: "---\nname: careful\ndescription: Check\n---\nCheck your work.\n",
					},
				],
			})
			const skill = (version = "") => `{type: skill, artifact_id: ${id}${version}}`
			yield* write(reporter, `${agentSource("Reporter")}skills: [${skill()}]\n`)
			yield* reporterRow([reporter], "--yes")
			yield* created(["artifacts:versions", "create", "--artifact-id", id], {
				version: 1,
				files: [skillFile("Be shorter.")],
			})
			const edited = (version = "") =>
				`${agentSource("Reporter")}skills: [{type: skill, artifact_id: ${other}}, ${skill(version)}]\n`
			yield* write(reporter, edited())
			expect((yield* reporterRow([reporter])).reason).toContain(
				`${id}, so the Agent keeps version 1`,
			)
			yield* reporterRow([reporter], "--yes")
			yield* write(reporter, edited(", version: 1"))
			expect((yield* reporterRow([reporter])).action).toBe("unchanged")
			yield* write(reporter, edited(", version: 2"))
			expect((yield* reporterRow([reporter])).action).toBe("update")
		}),
	))

it("counts the version that the same apply gives a subagent named by its ID", () =>
	testProject(({ reporterRow, write, idOf }) =>
		Effect.gen(function* () {
			const helper = "agents/helper.yaml"
			yield* write(helper, agentSource("Helper"))
			yield* write(reporter, agentSource("Reporter"))
			yield* reporterRow(["."], "--yes")
			const id = yield* idOf(helper)
			yield* write(reporter, `${agentSource("Reporter")}subagents: {agents: [{agent_id: ${id}}]}\n`)
			yield* reporterRow(["."], "--yes")
			yield* write(helper, `${agentSource("Helper")}system: Help.\n`)
			expect(yield* reporterRow(["."])).toEqual({
				action: "unchanged",
				reason: `The file names no version of ${id}, so the Agent keeps version 1; the newest is 2. Write version: 2 to move it.`,
			})
		}),
	))

it("says that what a file no longer sets in an OpenAPI toolset stays", () =>
	testProject(({ reporterRow, write }) =>
		Effect.gen(function* () {
			const operation = (name: string, method: string, stated: Body = {}) => ({
				name,
				description: name,
				method,
				path: `/${name}`,
				parameters: [],
				...stated,
			})
			const source = (signIn: Body, close: Body, rest: ReadonlyArray<Body> = []) =>
				`${agentSource("Reporter")}tools: ${JSON.stringify([
					{
						type: "openapi_toolset",
						name: "billing",
						base_url: "https://billing.example.com",
						...signIn,
						operations: [operation("close", "post", close), operation("list", "get"), ...rest],
					},
				])}\n`
			yield* write(
				reporter,
				source(
					{ sign_in: { base_url: "https://billing.example.com", credentials: [] } },
					{ effect: "destructive" },
				),
			)
			yield* reporterRow([reporter], "--yes")
			expect(yield* reporterRow([reporter])).toEqual({ action: "unchanged", reason: undefined })

			yield* write(reporter, source({}, {}))
			expect(yield* reporterRow([reporter])).toEqual({
				action: "unchanged",
				reason:
					"The file leaves out sign_in and the effect of close in the toolset billing, so the saved values stay until something else in tools changes.",
			})
			yield* write(reporter, source({}, {}, [operation("open", "post")]))
			expect(yield* reporterRow([reporter], "--yes")).toEqual({
				action: "update",
				reason: undefined,
			})
			expect(yield* reporterRow([reporter])).toEqual({ action: "unchanged", reason: undefined })
		}),
	))

it("names the files outside the selection that keep the old version of an Agent", () =>
	testProject(({ reporterRow, write }) =>
		Effect.gen(function* () {
			const lead = "agents/lead.yaml"
			yield* write(cloud, "name: Cloud\n")
			yield* write(reporter, agentSource("Reporter"))
			yield* write(report, reportSource("Report"))
			yield* write(
				"automations/pinned.yaml",
				reportSource("Pinned", "{path: ../agents/reporter.yaml, version: 1}"),
			)
			yield* write(
				lead,
				`${agentSource("Lead")}subagents: {agents: [{agent_id: ./reporter.yaml}]}\n`,
			)
			yield* reporterRow(["."], "--yes")
			yield* write(reporter, `${agentSource("Reporter")}system: Be brief.\n`)

			const alone = `./${lead} keeps the version it has until you apply it too, for example with \`checkfu apply .\`.`
			expect(yield* reporterRow(["."])).toEqual({ action: "update", reason: undefined })
			expect(yield* reporterRow([report])).toEqual({ action: "update", reason: alone })
			expect(yield* reporterRow([reporter])).toEqual({
				action: "update",
				reason: `./${lead}, ./${report} keep the version they have until you apply them too, for example with \`checkfu apply .\`.`,
			})

			// A file that cannot be read stops nothing when it is not selected.
			yield* write(report, "name: [\n")
			expect(yield* reporterRow([reporter], "--yes")).toEqual({ action: "update", reason: alone })
			expect(yield* reporterRow([reporter])).toEqual({ action: "unchanged", reason: undefined })
		}),
	))
