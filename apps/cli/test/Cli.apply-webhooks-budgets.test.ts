import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import type { Budget } from "@checkfu/sdk/Schemas"
import type { Webhook } from "@checkfu/sdk/Api"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import type * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { parse, stringify } from "yaml"
import { RETRY_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"

const testServer = makeTestServer().pipe(
	Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture-model"),
)

interface Row {
	readonly file: string
	readonly action: string
	readonly id: string
	readonly fields?: ReadonlyArray<string>
	readonly reason?: string
}

const project = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const root = yield* fs.makeTempDirectoryScoped()
	const write = (file: string, body: Schema.JsonObject) =>
		Effect.gen(function* () {
			yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
			yield* fs.writeFileString(path.join(root, file), stringify(body))
		})
	return { root, write, lock: path.join(root, "checkfu-lock.json") }
})

const onServer = (cli: Effect.Success<typeof testServer>) => {
	const options = { fileSystem: NodeFileSystem.layer }
	const read = <A>(args: ReadonlyArray<string>, stdin?: Schema.JsonObject) =>
		Effect.gen(function* () {
			const result = yield* cli.run(
				[...args],
				stdin === undefined ? options : { ...options, stdin: JSON.stringify(stdin) },
			)
			expect(result.exitCode, result.stderr).toBe(0)
			return JSON.parse(result.stdout) as A
		})
	return {
		read,
		run: (...args: Array<string>) => cli.run(args, options),
		apply: (root: string, ...flags: Array<string>) =>
			read<ReadonlyArray<Row>>([
				"apply",
				"--lock-file",
				`${root}/checkfu-lock.json`,
				...flags,
				root,
			]),
		webhooks: Effect.map(
			read<{ readonly data: ReadonlyArray<Webhook> }>(["webhooks", "list"]),
			({ data }) => data,
		),
		budgets: Effect.map(
			read<{ readonly data: ReadonlyArray<Budget> }>(["budgets", "list"]),
			({ data }) => data,
		),
	}
}

const actions = (rows: ReadonlyArray<Row>) => rows.map(({ file, action }) => `${action} ${file}`)

const provided = <A, E>(
	effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) =>
	Effect.runPromise(
		Effect.scoped(effect).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

const declare = Effect.gen(function* () {
	const files = yield* project
	yield* files.write("agents/triage.yaml", { name: "Triage", model: "fixture-model" })
	yield* files.write("webhooks/alerts.yaml", {
		url: "https://hooks.example.com/checkfu",
		description: "Alerts",
		event_types: ["session.status_idled", "session.status_idled"],
		filters: { agent_ids: ["../agents/triage.yaml"] },
	})
	yield* files.write("budgets/triage.yaml", {
		name: "Triage spend",
		scope_kind: "agent",
		scope_resource_id: "../agents/triage.yaml",
		hard_limit: 1000,
		action: "block",
	})
	yield* files.write("budgets/all.yaml", {
		name: "All tokens",
		metric: "total_tokens",
		hard_limit: 9,
	})
	return files
})

it("previews a new budget on the command line but rejects a preview flag in saved settings", () =>
	provided(
		Effect.gen(function* () {
			const server = onServer(yield* testServer)
			const preview = yield* server.read<{ effect: { blocks_now: boolean } }>([
				"budgets",
				"create",
				"--name",
				"Trial",
				"--hard-limit",
				"1000",
				"--dry-run",
			])
			expect(preview.effect.blocks_now).toBe(false)
			expect(yield* server.budgets).toEqual([])
			const { write, lock, root } = yield* project
			yield* write("budgets/preview.yaml", { name: "Trial", hard_limit: 1000, dry_run: true })
			const applied = yield* server.run("apply", "--lock-file", lock, "--yes", root)
			expect(applied.exitCode).not.toBe(0)
			expect(applied.stderr).toContain("dry_run")
			expect(yield* server.budgets).toEqual([])
		}),
	))

it("creates, updates and removes the webhooks and budgets a project declares", () =>
	provided(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const { root, write, lock } = yield* declare
			const server = onServer(yield* testServer)
			const applied = yield* server.run("apply", "--lock-file", lock, "--yes", root)
			expect(applied.exitCode, applied.stderr).toBe(0)
			const created = JSON.parse(applied.stdout) as ReadonlyArray<Row>
			expect(actions(created).toSorted()).toEqual([
				"create ./agents/triage.yaml",
				"create ./budgets/all.yaml",
				"create ./budgets/triage.yaml",
				"create ./webhooks/alerts.yaml",
			])
			const idOf = (file: string) => created.find((row) => row.file === file)?.id ?? ""
			const agent = idOf("./agents/triage.yaml")
			const webhook = idOf("./webhooks/alerts.yaml")
			const budget = idOf("./budgets/triage.yaml")
			expect(applied.stderr).toContain(`checkfu webhooks rotate-secret --webhook-id ${webhook}`)
			expect(applied.stdout + applied.stderr + (yield* fs.readFileString(lock))).not.toContain(
				"whsec_",
			)
			expect(yield* server.webhooks).toMatchObject([
				{ id: webhook, event_types: ["session.status_idled"], filters: { agent_ids: [agent] } },
			])
			expect((yield* server.budgets).find(({ id }) => id === budget)).toMatchObject({
				scope_resource_id: agent,
				soft_limit: 800,
				action: "block",
			})
			const again = yield* server.apply(root, "--yes")
			expect(new Set(again.map(({ action }) => action))).toEqual(new Set(["unchanged"]))

			yield* server.read(["webhooks", "update", "--webhook-id", webhook], { description: "Edited" })
			yield* server.read(["budgets", "update", "--budget-id", budget], { hard_limit: 5000 })
			const drift = (yield* server.apply(root, "--dry-run")).filter(
				({ action }) => action === "blocked",
			)
			expect(drift.map(({ file, fields }) => `${file} ${fields?.join()}`).toSorted()).toEqual([
				"./budgets/triage.yaml soft_limit,hard_limit",
				"./webhooks/alerts.yaml description",
			])
			expect(drift[0]?.reason).toContain("Remote configuration changed")
			yield* server.apply(root, "--yes", "--force")
			expect((yield* server.webhooks)[0]?.description).toBe("Alerts")
			expect((yield* server.budgets).find(({ id }) => id === budget)?.hard_limit).toBe(1000)

			yield* write("webhooks/alerts.yaml", {
				url: "https://hooks.example.com/checkfu",
				event_types: ["*"],
			})
			const updated = yield* server.apply(root, "--yes")
			expect(updated.find(({ id }) => id === webhook)).toMatchObject({
				action: "update",
				fields: ["description", "event_types", "filters"],
			})
			expect(yield* server.webhooks).toMatchObject([
				{ id: webhook, description: "", event_types: ["*"], filters: {} },
			])

			yield* write("budgets/all.yaml", { name: "All", window_kind: "daily", hard_limit: 9 })
			const refused = yield* server.run("apply", "--lock-file", lock, "--yes", "--force", root)
			expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
			expect(refused.stderr).toContain(
				"metric, window_kind can only be set when a budget is created",
			)

			yield* fs.remove(`${root}/budgets`, { recursive: true })
			yield* fs.remove(`${root}/webhooks`, { recursive: true })
			const pruned = yield* server.apply(root, "--yes", "--prune")
			expect(actions(pruned).toSorted()).toEqual([
				"archive ./budgets/all.yaml",
				"archive ./budgets/triage.yaml",
				"delete ./webhooks/alerts.yaml",
				"unchanged ./agents/triage.yaml",
			])
			expect([yield* server.webhooks, yield* server.budgets]).toEqual([[], []])
		}),
	))

it("leaves the budget and the webhook of an agent alone when only the agent was edited elsewhere", () =>
	provided(
		Effect.gen(function* () {
			const { root } = yield* declare
			const server = onServer(yield* testServer)
			const created = yield* server.apply(root, "--yes")
			const agent = created.find(({ file }) => file === "./agents/triage.yaml")?.id ?? ""
			yield* server.read(["agents", "update", "--agent-id", agent], {
				version: 1,
				description: "Edited in the Dashboard",
			})
			expect(actions(yield* server.apply(root, "--dry-run")).toSorted()).toEqual([
				"blocked ./agents/triage.yaml",
				"unchanged ./budgets/all.yaml",
				"unchanged ./budgets/triage.yaml",
				"unchanged ./webhooks/alerts.yaml",
			])
		}),
	))

it("says in an empty folder where it looked, and how a Markdown resource starts", () =>
	provided(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const { root, lock } = yield* project
			const server = onServer(yield* testServer)
			const apply = (path: string) =>
				Effect.map(
					server.run("apply", "--lock-file", lock, "--dry-run", path),
					({ stderr }) => stderr,
				)
			expect(yield* apply(root)).toContain(
				`No resource definitions found in ${JSON.stringify(root)}. Add a file`,
			)
			yield* fs.makeDirectory(`${root}/agents`)
			yield* fs.writeFileString(`${root}/agents/helper.md`, "Answer questions.\n")
			expect(yield* apply(`${root}/agents/helper.md`)).toContain(
				"./agents/helper.md: a Markdown resource starts with a --- line",
			)
		}),
	))

it("keeps an explicit warning equal to the old default when raising a project budget", () =>
	provided(
		Effect.gen(function* () {
			const { root, write } = yield* project
			const server = onServer(yield* testServer)
			const file = "budgets/all.yaml"
			const budget = { name: "All", soft_limit: 40_000_000 }
			yield* write(file, { ...budget, hard_limit: 50_000_000 })
			yield* server.apply(root, "--yes")
			yield* write(file, { ...budget, hard_limit: 500_000_000 })
			expect(actions(yield* server.apply(root, "--dry-run"))).toEqual(["update ./budgets/all.yaml"])
			yield* server.apply(root, "--yes")
			expect(yield* server.budgets).toMatchObject([{ ...budget, hard_limit: 500_000_000 }])
			expect(actions(yield* server.apply(root, "--dry-run"))).toEqual([
				"unchanged ./budgets/all.yaml",
			])
		}),
	))

it("warns at the default of a project budget that sets no soft limit, and moves it with the limit", () =>
	provided(
		Effect.gen(function* () {
			const { root, write } = yield* project
			const server = onServer(yield* testServer)
			const warning = Effect.map(server.budgets, ([budget]) => budget?.soft_limit)
			yield* write("budgets/all.yaml", { name: "All", hard_limit: 1 })
			yield* server.apply(root, "--yes")
			expect(yield* warning).toBe(1)
			yield* write("budgets/all.yaml", { name: "All", hard_limit: 2000 })
			yield* server.apply(root, "--yes")
			expect(yield* warning).toBe(1600)
			expect(actions(yield* server.apply(root, "--yes"))).toEqual(["unchanged ./budgets/all.yaml"])
		}),
	))

it("warns that applying a paused webhook in another workspace turns deliveries on", () =>
	provided(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const { root } = yield* declare
			const source = onServer(yield* testServer)
			yield* source.apply(root, "--yes")
			const [hook] = yield* source.webhooks
			if (!hook) {
				throw new Error("Expected a webhook")
			}
			yield* source.read(["webhooks", "pause", "--webhook-id", hook.id])
			const target = yield* fs.makeTempDirectoryScoped()
			const result = yield* source.run("export", target)
			expect(result.exitCode, result.stderr).toBe(0)
			yield* fs.remove(`${target}/checkfu-lock.json`)
			const empty = onServer(yield* testServer)
			yield* empty.apply(target, "--yes")
			expect((yield* empty.webhooks).map(({ status }) => status)).toEqual(["active"])
			expect((yield* source.webhooks).map(({ status }) => status)).toEqual(["paused"])
			expect(result.stderr).toContain("webhooks/alerts.yaml")
			expect(result.stderr).toContain("creates them active")
			expect(result.stderr).not.toContain(hook.url)
		}),
	))

it("reproduces exported webhooks and budgets on an empty workspace", () =>
	provided(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const { root } = yield* declare
			const server = onServer(yield* testServer)
			yield* server.apply(root, "--yes")
			const target = yield* fs.makeTempDirectoryScoped()
			yield* server.read(["export", target])
			expect(parse(yield* fs.readFileString(`${target}/webhooks/alerts.yaml`))).toMatchObject({
				filters: { agent_ids: ["../agents/triage.yaml"] },
			})
			expect(parse(yield* fs.readFileString(`${target}/budgets/triage-spend.yaml`))).toMatchObject({
				scope_resource_id: "../agents/triage.yaml",
			})
			const same = yield* server.apply(target, "--dry-run")
			expect(new Set(same.map(({ action }) => action))).toEqual(new Set(["unchanged"]))

			yield* fs.remove(`${target}/checkfu-lock.json`)
			const empty = onServer(yield* testServer)
			yield* empty.apply(target, "--yes")
			const webhook = ({ url, description, event_types }: Webhook) => [
				url,
				description,
				event_types,
			]
			const budget = ({
				name,
				scope_kind,
				metric,
				window_kind,
				soft_limit,
				hard_limit,
				action,
			}: Budget) =>
				[name, scope_kind, metric, window_kind, soft_limit, hard_limit, action].join(" ")
			expect((yield* empty.webhooks).map(webhook)).toEqual((yield* server.webhooks).map(webhook))
			expect((yield* empty.budgets).map(budget).toSorted()).toEqual(
				(yield* server.budgets).map(budget).toSorted(),
			)
		}),
	))

it("finishes a budget create whose answer was lost without making a second one", () =>
	provided(
		Effect.gen(function* () {
			const { root, lock } = yield* declare
			const cli = yield* testServer
			const server = onServer(cli)
			const lost = yield* cli.run(["apply", "--lock-file", lock, "--yes", root], {
				fileSystem: NodeFileSystem.layer,
				interceptFetch: async (next, request) => {
					const response = await next(request)
					if (request.method === "POST" && new URL(request.url).pathname === "/v1/budgets") {
						throw new TypeError("connection lost")
					}
					return response
				},
			})
			expect(lost.exitCode).not.toBe(0)
			yield* server.apply(root, "--yes")
			expect((yield* server.budgets).map(({ name }) => name).toSorted()).toEqual([
				"All tokens",
				"Triage spend",
			])
		}),
	))

it("refuses to create a second one of the same name when the lock file is missing", () =>
	provided(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const { root, write, lock } = yield* declare
			yield* write("environments/cloud.yaml", { name: "Cloud" })
			yield* write("memory_stores/notes.yaml", { name: "Notes" })
			yield* write("vaults/keys.yaml", { display_name: "Keys" })
			yield* write("automations/report.yaml", {
				name: "Report",
				agent: "../agents/triage.yaml",
				environment_id: "../environments/cloud.yaml",
				initial_events: [{ type: "user.message", content: [{ type: "text", text: "Go" }] }],
			})
			yield* write("agents/old.yaml", { name: "Old", model: "fixture-model" })
			const cli = yield* testServer
			const server = onServer(cli)
			const apply = (...flags: Array<string>) =>
				server.run("apply", "--lock-file", lock, ...flags, root)
			const first = yield* apply("--yes")
			expect(first.exitCode, first.stderr).toBe(0)
			const created = JSON.parse(first.stdout) as ReadonlyArray<Row>
			const old = created.find(({ file }) => file === "./agents/old.yaml")?.id ?? ""
			yield* server.read(["agents", "archive", "--agent-id", old])
			expect((yield* apply("--dry-run", "--force")).stderr).toBe("")

			yield* fs.remove(lock)
			const preview = yield* apply("--dry-run")
			expect(preview.exitCode, preview.stderr).toBe(0)
			const planned = JSON.parse(preview.stdout) as ReadonlyArray<Row>
			expect(
				Object.fromEntries(
					planned.map(({ file, action, reason }) => [
						file,
						[action, reason?.replace(/"[^"]*"/u, "NAME")],
					]),
				),
			).toEqual(
				Object.fromEntries(
					created.map(({ file, id }) => [
						file,
						id === old
							? ["create", expect.stringContaining("does not list the model")]
							: ["blocked", `NAME already exists as ${id}.`],
					]),
				),
			)
			expect(planned.find(({ file }) => file === "./webhooks/alerts.yaml")?.reason).toContain(
				'"https://hooks.example.com/checkfu" already exists',
			)

			const refused = yield* apply("--yes")
			expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
			for (const text of [refused.stderr, preview.stderr]) {
				expect(text).toContain("There is no checkfu-lock.json")
				expect(text).toContain("export <new folder>")
				expect(text).toContain("--force")
			}
			expect(refused.stderr).toContain('./agents/triage.yaml: "Triage" already exists as ')
			expect(yield* fs.exists(lock)).toBe(false)
			expect(yield* server.webhooks).toHaveLength(1)

			const workspace = yield* server.read<{ readonly id: string }>([
				"workspaces",
				"create",
				"--name",
				"second",
			])
			const elsewhere = yield* cli.run(
				["apply", "--lock-file", `${root}/checkfu-lock.second.json`, "--yes", root],
				{
					fileSystem: NodeFileSystem.layer,
					env: { CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_WORKSPACE: workspace.id },
				},
			)
			expect(elsewhere.exitCode, elsewhere.stderr).toBe(0)
			expect(elsewhere.stderr).not.toContain("already exists")

			const forced = yield* apply("--yes", "--force")
			expect(forced.exitCode, forced.stderr).toBe(0)
			expect(
				forced.stderr.split("\n").filter((line) => line.includes("beside existing ones")),
			).toEqual([
				`With --force and no checkfu-lock.json, apply creates ${created.length - 1} resources beside existing ones of the same name.`,
			])
			expect(yield* server.webhooks).toHaveLength(2)
			expect((yield* apply("--yes", "--force")).stderr).not.toContain("beside existing ones")
		}),
	))

it("stops a first apply when it cannot tell what already exists, unless the key may not read it", () =>
	provided(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const { root, write, lock } = yield* project
			yield* write("agents/triage.yaml", { name: "Triage", model: "fixture-model" })
			const cli = yield* testServer
			const apply = (answer: () => Response) =>
				Effect.gen(function* () {
					let writes = 0
					const result = yield* cli.run(["apply", "--lock-file", lock, "--yes", root], {
						fileSystem: NodeFileSystem.layer,
						interceptFetch: (next, request) => {
							writes += request.method === "GET" ? 0 : 1
							return request.method === "GET" && new URL(request.url).pathname === "/v1/agents"
								? Promise.resolve(answer())
								: next(request)
						},
					})
					return { ...result, writes }
				})
			for (const status of [429, 503]) {
				const stopped = yield* apply(() => new Response("", { status }))
				expect(stopped.exitCode).toBe(RETRY_EXIT_CODE)
				expect(stopped.stderr).toContain(
					"Nothing was applied, because apply could not check agents",
				)
				expect(stopped.writes).toBe(0)
				expect(yield* fs.exists(lock)).toBe(false)
			}
			const unread = yield* apply(() =>
				Response.json(
					{
						type: "error",
						error: { type: "permission_error", message: "This call needs the agents:read scope." },
						request_id: "req_1",
					},
					{ status: 403 },
				),
			)
			expect(unread.exitCode, unread.stderr).toBe(0)
			expect(unread.stderr).toContain("Could not check agents for the same names: ")
			expect(unread.writes).toBe(1)
		}),
	))
