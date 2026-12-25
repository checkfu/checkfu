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
import { USAGE_EXIT_CODE } from "../src/Errors.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"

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

it("names what a first apply would create a second time, and still applies", () =>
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
			const server = onServer(yield* testServer)
			const apply = (...flags: Array<string>) =>
				server.run("apply", "--lock-file", lock, ...flags, root)
			const first = yield* apply("--yes")
			expect(first.exitCode, first.stderr).toBe(0)
			expect(first.stderr).not.toContain("already exists")
			const created = JSON.parse(first.stdout) as ReadonlyArray<Row>
			const old = created.find(({ file }) => file === "./agents/old.yaml")?.id ?? ""
			yield* server.read(["agents", "archive", "--agent-id", old])

			const tracked = yield* apply("--dry-run", "--force")
			expect(tracked.stderr).toBe("")

			yield* fs.remove(lock)
			const preview = yield* apply("--dry-run")
			expect(preview.exitCode, preview.stderr).toBe(0)
			const [advice, ...found] = preview.stderr.trimEnd().split("\n").toReversed()
			expect(found.map((line) => line.replace(/"[^"]*"/u, "NAME")).toSorted()).toEqual(
				created
					.filter(({ id }) => id !== old)
					.map(({ file, id }) => `${file}: NAME already exists as ${id}.`)
					.toSorted(),
			)
			expect(preview.stderr).toContain('"https://hooks.example.com/checkfu" already exists as wh')
			expect(advice).toContain("There is no checkfu-lock.json")
			expect(advice).toContain("checkfu export <new folder>")
			expect(
				new Set((JSON.parse(preview.stdout) as ReadonlyArray<Row>).map((r) => r.action)),
			).toEqual(new Set(["create"]))

			const second = yield* apply("--yes")
			expect(second.exitCode, second.stderr).toBe(0)
			expect(second.stderr).toContain('./agents/triage.yaml: "Triage" already exists as ')
			expect(yield* server.webhooks).toHaveLength(2)
		}),
	))

it("applies although the existing resources cannot be listed", () =>
	provided(
		Effect.gen(function* () {
			const { root, write, lock } = yield* project
			yield* write("agents/triage.yaml", { name: "Triage", model: "fixture-model" })
			const cli = yield* testServer
			const result = yield* cli.run(["apply", "--lock-file", lock, "--yes", root], {
				fileSystem: NodeFileSystem.layer,
				interceptFetch: (next, request) =>
					request.method === "GET" && new URL(request.url).pathname === "/v1/agents"
						? Promise.resolve(new Response("", { status: 503 }))
						: next(request),
			})
			expect(result.exitCode, result.stderr).toBe(0)
			expect(result.stderr).toContain("Could not check agents for the same names: ")
			expect(result.stderr).not.toContain("There is no checkfu-lock.json")
		}),
	))
