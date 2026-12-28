import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import { USAGE_EXIT_CODE } from "../src/Errors.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions } from "./helpers/CliHarness.ts"

interface Row {
	readonly file: string
	readonly action: string
	readonly id?: string
	readonly reason?: string
}

const agent = (name: string, model = "gpt-6.2-sol") => `name: ${name}\nmodel: ${model}\n`

const project = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const root = yield* fs.makeTempDirectoryScoped()
	const lock = path.join(root, "checkfu-lock.json")
	const cli = yield* makeTestServer().pipe(Effect.provideService(IsSupportedAgentModel, () => true))
	const run = (flags: ReadonlyArray<string>, options?: CliRunOptions) =>
		cli.run(["apply", "--lock-file", lock, ...flags, root], {
			...options,
			fileSystem: NodeFileSystem.layer,
		})
	return {
		cli,
		fs,
		lock,
		run,
		rows: (flags: ReadonlyArray<string>, options?: CliRunOptions) =>
			Effect.map(run(flags, options), ({ exitCode, stderr, stdout }) => {
				if (exitCode !== 0) {
					throw new Error(stderr)
				}
				return new Map(
					(JSON.parse(stdout) as ReadonlyArray<Row>).map((row) => [row.file, row] as const),
				)
			}),
		write: (file: string, text: string) =>
			fs
				.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
				.pipe(Effect.andThen(fs.writeFileString(path.join(root, file), text))),
		agents: Effect.map(
			cli.run(["agents", "list"]),
			({ stdout }) =>
				(JSON.parse(stdout) as { readonly data: ReadonlyArray<{ readonly name: string }> }).data
					.length,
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

const refusingModels = (status: number, type: string): CliRunOptions => ({
	interceptFetch: (next, request) =>
		new URL(request.url).pathname.startsWith("/v1/models/")
			? Promise.resolve(
					Response.json(
						{ type: "error", error: { type, message: "No." }, request_id: "req_models" },
						{ status },
					),
				)
			: next(request),
})

it("checks an Agent's profiles once, leaving the decision to the API when the list is private", () =>
	inProject(({ cli, rows, write }) =>
		Effect.gen(function* () {
			yield* write("agents/helper.yaml", agent("Helper"))
			yield* write("environments/cloud.yaml", "name: Cloud\n")
			const id = (yield* rows(["--yes"])).get("./agents/helper.yaml")?.id ?? ""
			for (const name of ["first", "second"]) {
				yield* write(
					`automations/${name}.yaml`,
					`name: ${name}\nagent: {path: ../agents/helper.yaml, profile: stable}\nenvironment_id: ../environments/cloud.yaml\ninitial_events: [{type: user.message, content: [{type: text, text: Write.}]}]\n`,
				)
			}
			const publish = yield* cli.run([
				"agents",
				"create-profile",
				"--agent-id",
				id,
				"--name",
				"stable",
				"--follow",
				"latest",
			])
			expect(publish.exitCode, publish.stderr).toBe(0)
			let reads = 0
			const limited: CliRunOptions = {
				interceptFetch: (next, request) => {
					if (new URL(request.url).pathname.endsWith("/profiles")) {
						reads++
						return Promise.resolve(
							Response.json(
								{
									type: "error",
									error: { type: "permission_error", message: "No." },
									request_id: "req_profiles",
								},
								{ status: 403 },
							),
						)
					}
					return next(request)
				},
			}
			expect((yield* rows(["--yes"], limited)).get("./automations/first.yaml")?.action).toBe(
				"create",
			)
			expect(reads).toBe(1)
			expect((yield* rows(["--dry-run"], limited)).get("./automations/second.yaml")?.action).toBe(
				"unchanged",
			)
			expect(reads).toBe(1)
		}),
	))

it("blocks unsupported Environment options before writing a sibling file", () =>
	inProject(({ agents, rows, run, write }) =>
		Effect.gen(function* () {
			yield* write("agents/a.yaml", agent("Valid"))
			const cdp = { type: "cdp", url: "wss://browser.example.com/session" }
			const networking = { type: "limited", allowed_hosts: [] }
			const configs = [
				{ type: "self_hosted", machine: { instance_type: "standard-2" } },
				{ type: "cloud", browser: cdp },
				{ type: "self_hosted", browser: cdp, networking },
				{ type: "cloud", browser: { type: "cloud" }, networking },
			]
			for (const [index, config] of configs.entries()) {
				yield* write(
					`environments/env${index}.json`,
					JSON.stringify({ name: `Test ${index}`, config }),
				)
			}
			const plan = yield* rows(["--dry-run"])
			expect(configs.map((_, i) => plan.get(`./environments/env${i}.json`)?.reason)).toEqual([
				expect.stringContaining("machine applies only"),
				expect.stringContaining("CDP browser requires"),
				expect.stringContaining("CDP browser requires"),
				expect.stringContaining("public hostname"),
			])
			expect((yield* run(["--yes"])).exitCode).toBe(USAGE_EXIT_CODE)
			expect(yield* agents).toBe(0)
		}),
	))

it("refuses a pinned Agent version that this apply cannot reach, before it creates anything", () =>
	inProject(({ agents, rows, run, write }) =>
		Effect.gen(function* () {
			yield* write("agents/helper.yaml", agent("Helper"))
			const lead = (pin: string) =>
				`${agent("Lead")}subagents:\n  agents:\n    - agent_id: ./helper.yaml\n${pin}`
			const flow = (pin: string) =>
				`name: Report\nstart: draft\nnodes:\n  draft:\n    type: agent\n    agent: ${pin}\n    environment_id: ../environments/cloud.yaml\n    prompt: Draft.\n    then: { done: end, needs_action: null, error: null }\n  end: { type: end, result: done }\n`
			yield* write("environments/cloud.yaml", "name: Cloud\n")
			yield* write("agents/lead.yaml", lead("      version: 2\n"))
			yield* write("automations/report.yaml", flow("{ path: ../agents/helper.yaml, version: 3 }"))
			const refused = yield* run(["--yes"])
			expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain(
				"./agents/lead.yaml: subagents.agents[0] pins version 2 of ./agents/helper.yaml, whose newest version in this workspace will be 1. Name the Agent without a version.",
			)
			expect(refused.stderr).toContain(
				"./automations/report.yaml: nodes.draft.agent pins version 3 of ./agents/helper.yaml",
			)
			expect((yield* rows(["--dry-run"])).get("./agents/lead.yaml")?.action).toBe("blocked")
			expect(yield* agents).toBe(0)

			yield* write("agents/lead.yaml", lead("      version: 1\n"))
			yield* write("automations/report.yaml", flow("../agents/helper.yaml"))
			yield* rows(["--yes"])
			yield* write("agents/helper.yaml", `${agent("Helper")}description: Second\n`)
			yield* write("automations/report.yaml", flow("{ path: ../agents/helper.yaml, version: 2 }"))
			expect((yield* rows(["--yes"])).get("./agents/helper.yaml")?.action).toBe("update")
			yield* write("automations/report.yaml", flow("{ path: ../agents/helper.yaml, version: 3 }"))
			expect((yield* rows(["--dry-run"])).get("./automations/report.yaml")).toMatchObject({
				action: "blocked",
				reason: expect.stringContaining("will be 2."),
			})
		}),
	))

it("warns when a new file has the name of a resource the lock file does not list", () =>
	inProject(({ agents, fs, lock, rows, write }) =>
		Effect.gen(function* () {
			yield* write("agents/support.yaml", agent("Support"))
			yield* rows(["--yes"])
			const before = yield* fs.readFileString(lock)
			yield* write("agents/editor.yaml", agent("Editor"))
			yield* write("agents/second.yaml", agent("Support"))
			const applied = yield* rows(["--yes"])
			const editor = applied.get("./agents/editor.yaml")?.id
			expect(applied.get("./agents/editor.yaml")?.reason).toBeUndefined()
			expect(applied.get("./agents/second.yaml")?.reason).toBeUndefined()

			const complete = yield* fs.readFileString(lock)
			yield* fs.writeFileString(lock, before)
			const planned = (yield* rows(["--dry-run"])).get("./agents/editor.yaml")
			expect(planned).toMatchObject({
				action: "create",
				reason: expect.stringContaining(
					`"Editor" already exists as ${editor}. checkfu-lock.json does not list it, so this makes a second one.`,
				),
			})
			const count = yield* agents
			expect((yield* rows(["--yes"])).get("./agents/editor.yaml")?.reason).toBe(planned?.reason)
			expect(yield* agents).toBe(count + 2)

			yield* fs.writeFileString(lock, complete)
			expect((yield* rows(["--dry-run"])).get("./agents/editor.yaml")).toMatchObject({
				action: "unchanged",
				id: editor,
			})
		}),
	))

it("does not stop when the names cannot be listed beside a lock file", () =>
	inProject(({ rows, write }) =>
		Effect.gen(function* () {
			yield* write("agents/one.yaml", agent("One"))
			yield* rows(["--yes"])
			yield* write("agents/two.yaml", agent("Two"))
			const applied = yield* rows(["--yes"], {
				interceptFetch: (next, request) =>
					request.method === "GET" && new URL(request.url).pathname === "/v1/agents"
						? Promise.resolve(
								Response.json(
									{
										type: "error",
										error: { type: "invalid_request_error", message: "No." },
										request_id: "req_list",
									},
									{ status: 400 },
								),
							)
						: next(request),
			})
			expect(applied.get("./agents/two.yaml")).toMatchObject({ action: "create" })
		}),
	))

it("warns of a model the deployment does not list only when the model is new", () =>
	inProject(({ rows, write }) =>
		Effect.gen(function* () {
			const missing = refusingModels(404, "not_found_error")
			const row = (options: CliRunOptions, flag = "--dry-run") =>
				Effect.map(rows([flag], options), (found) => found.get("./agents/one.yaml"))
			yield* write("agents/one.yaml", agent("One", "fixture-modle"))
			expect(yield* row(missing)).toMatchObject({
				action: "create",
				reason: expect.stringContaining('does not list the model "fixture-modle"'),
			})
			expect((yield* row(refusingModels(403, "permission_error")))?.reason).toBeUndefined()
			yield* row(missing, "--yes")
			yield* write("agents/one.yaml", `${agent("One", "fixture-modle")}description: Changed\n`)
			const update = yield* row(missing)
			expect(update?.action).toBe("update")
			expect(update?.reason).toBeUndefined()
			yield* write("agents/one.yaml", agent("One", "other-model"))
			expect((yield* row(missing))?.reason).toContain('"other-model"')
		}),
	))

it("applies a model the Agent already names as a fallback, though new Agents are refused it", () =>
	inProject(({ rows, write }) =>
		Effect.gen(function* () {
			const retired: CliRunOptions = {
				interceptFetch: (next, request) => {
					const { pathname } = new URL(request.url)
					return pathname.startsWith("/v1/models/")
						? Promise.resolve(
								Response.json({
									type: "model",
									id: decodeURIComponent(pathname.slice("/v1/models/".length)),
									usable: false,
									unusable_reason: "model_retired",
									retires_on: "2026-01-01",
								}),
							)
						: next(request)
				},
			}
			const models = (main: string, fallback: string) =>
				`name: One
model:
  id: ${main}
  fallbacks:
    - id: ${fallback}
`
			yield* write("agents/one.yaml", models("first-model", "second-model"))
			yield* rows(["--yes"])
			yield* write("agents/one.yaml", models("second-model", "first-model"))
			expect((yield* rows(["--yes"], retired)).get("./agents/one.yaml")?.action).toBe("update")
		}),
	))

it.each(["workspace-default", "workspace-fast"])("does not warn of the model %s", (alias) =>
	inProject(({ rows, write }) =>
		Effect.gen(function* () {
			yield* write("agents/one.yaml", agent("One", alias))
			const planned = (yield* rows(["--dry-run"])).get("./agents/one.yaml")
			expect(planned?.action).toBe("create")
			expect(planned?.reason).toBeUndefined()
		}),
	),
)

it("leaves a pin to the API while the Agent's own create waits for confirmation", () =>
	inProject(({ cli, rows, run, write }) =>
		Effect.gen(function* () {
			yield* write("agents/helper.yaml", agent("Helper"))
			const lost = yield* run(["--yes"], {
				interceptFetch: async (next, request) => {
					const response = await next(request)
					if (request.method === "POST" && new URL(request.url).pathname === "/v1/agents") {
						throw new TypeError("connection lost")
					}
					return response
				},
			})
			expect(lost.exitCode).not.toBe(0)
			const listed = yield* cli.run(["agents", "list"])
			const id = (
				JSON.parse(listed.stdout) as { readonly data: ReadonlyArray<{ readonly id: string }> }
			).data[0]?.id
			const updated = yield* cli.run(["agents", "update", "--agent-id", id ?? ""], {
				stdin: JSON.stringify({ version: 1, description: "Second" }),
			})
			expect(updated.exitCode, updated.stderr).toBe(0)
			yield* write(
				"agents/lead.yaml",
				`${agent("Lead")}subagents:\n  agents:\n    - agent_id: ./helper.yaml\n      version: 2\n`,
			)
			expect((yield* rows(["--dry-run"])).get("./agents/lead.yaml")).toMatchObject({
				action: "create",
			})
		}),
	))

it.each(["http://ops.example.com/hook", "https://127.0.0.1/hook", "${OPS_URL}/hook"])(
	"refuses the webhook URL %s from the file alone",
	(url) =>
		inProject(({ agents, run, write }) =>
			Effect.gen(function* () {
				yield* write("agents/one.yaml", agent("One"))
				yield* write("webhooks/ops.yaml", `url: "${url}"\nevent_types: ["*"]\n`)
				for (const flag of ["--dry-run", "--yes"]) {
					const refused = yield* run([flag])
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain("./webhooks/ops.yaml: url must be a public HTTPS URL")
				}
				expect(yield* agents).toBe(0)
			}),
		),
)
