import { ProviderCredentialRegistry } from "@checkfu/api/Connection/ProviderCredentialRegistry"
import { makeProviderCredentialTestStore } from "../../api/test/helpers/ProviderCredentialTestStore.ts"
import {
	openApiEachPreviewGraph,
	openApiPreviewGraph,
} from "../../api/test/helpers/OpenApiPreviewGraph.ts"
import { readFile } from "node:fs/promises"
import { FAILURE_EXIT_CODE, RETRY_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import { OpenApiDocumentFetch } from "@checkfu/api/Http/OpenApiTools"
import {
	agentProjectFiles,
	automationProjectFiles,
	parseProjectDocument,
} from "@checkfu/authoring/document"
import { AutomationRunQueued, AutomationRunResource } from "@checkfu/sdk/Api"
import type { JsonAgent, JsonAutomation, JsonEnvironment } from "@checkfu/sdk/client"
import { ProjectLockfile, formatProjectLockfile } from "@checkfu/authoring/lockfile"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { stringify } from "yaml"
import { fingerprint } from "../src/Project/Resources.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunResult } from "./helpers/CliHarness.ts"

const makeProjectTestServer = (pendingProjectWrites = false) =>
	makeTestServer(undefined, { pendingProjectWrites }).pipe(
		Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture-model"),
	)

const plan = (result: CliRunResult) => {
	expect(result.stderr).toBe("")
	expect(result.exitCode, result.stderr).toBe(0)
	return JSON.parse(result.stdout) as ReadonlyArray<{ file: string; action: string; id?: string }>
}

describe("YAML projects", () => {
	it("explains how to split multiple YAML documents", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const fileSystem = NodeFileSystem.layer
					const file = path.join(root, "agent.yaml")
					const validate = () => cli.run(["agent", "validate", file], { fileSystem })
					yield* fs.writeFileString(file, "name: Private\n---\nname: Wrong\n")
					const result = yield* validate()
					expect(result.exitCode).toBe(USAGE_EXIT_CODE)
					expect(result.stderr).toContain("agent.yaml")
					expect(result.stderr).toContain("line 2, column 1")
					expect(result.stderr).toContain("Move the document after --- to a separate file.")
					expect(result.stderr).not.toMatch(/Private|parseAllDocuments/u)
					yield* fs.writeFileString(file, "name: Bob\nmodel: fixture-model\nsystem: |\n  ---\n")
					expect((yield* validate()).exitCode).toBe(0)
					yield* fs.writeFileString(file, "name: [")
					const malformed = yield* validate()
					expect(malformed.exitCode).toBe(USAGE_EXIT_CODE)
					expect(malformed.stderr).not.toContain("separate file")
					yield* fs.remove(file)
					yield* fs.writeFileString(
						path.join(root, "environment.yaml"),
						"name: Cloud\n---\nname: Other\n",
					)
					const preview = yield* cli.run(
						["apply", "--lock-file", path.join(root, "checkfu-lock.json"), "--dry-run", root],
						{ fileSystem },
					)
					expect(preview.exitCode).toBe(USAGE_EXIT_CODE)
					expect(preview.stderr).toContain("one definition per file")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("names the Environment file an automation lacks and creates nothing", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					yield* fs.makeDirectory(path.join(root, "agents"))
					yield* fs.makeDirectory(path.join(root, "automations"))
					yield* fs.writeFileString(
						path.join(root, "agents", "reporter.yaml"),
						"name: Reporter\nmodel: fixture-model\n",
					)
					yield* fs.writeFileString(
						path.join(root, "automations", "report.md"),
						"---\nname: Report\nagent: ../agents/reporter.yaml\n---\n\nWrite it.\n",
					)
					const refused = yield* cli.run(
						["apply", "--lock-file", path.join(root, "checkfu-lock.json"), "--yes", root],
						{ fileSystem: NodeFileSystem.layer },
					)
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain("environment_id: ../environments/cloud.yaml")
					expect(refused.stderr).not.toContain("--environment-id")
					const agents = yield* cli.run(["agents", "list", "--transform", "data.#.name"])
					expect(JSON.parse(agents.stdout)).not.toContain("Reporter")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it.each([
		["name: &agent Review\ndescription: *agent", "alias"],
		["name: Review\nmetadata:\n  2026: year", "Quote"],
		['name: Review\nmetadata:\n  "2026": year', null],
	] as const)("uses the same agent YAML policy for files and stdin: %s", (body, hint) =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const file = path.join(root, "agent.yaml")
					const fileSystem = NodeFileSystem.layer
					const source = `${body}\nmodel: fixture-model\n`
					yield* fs.writeFileString(file, source)
					const results = [
						yield* cli.run(["agent", "validate", file], { fileSystem }),
						yield* cli.run(
							["apply", "--lock-file", path.join(root, "checkfu-lock.json"), "--dry-run", root],
							{ fileSystem },
						),
						yield* cli.run(["agents", "create"], { stdin: source }),
					]
					for (const result of results) {
						expect(result.exitCode, result.stderr).toBe(hint === null ? 0 : USAGE_EXIT_CODE)
						if (hint !== null) {
							expect(result.stderr.toLowerCase()).toContain(hint.toLowerCase())
						}
					}
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		),
	)

	it("preserves an agent profile through apply and export", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const apply = () =>
						cli.run(["apply", "--lock-file", path.join(root, "checkfu-lock.json"), "--yes", root], {
							fileSystem: NodeFileSystem.layer,
						})
					yield* fs.writeFileString(
						path.join(root, "agent.yaml"),
						"name: Reporter\nmodel: fixture-model\n",
					)
					const [agent] = plan(yield* apply())
					const id = agent?.id ?? ""
					const made = yield* cli.run([
						"agents",
						"create-profile",
						"--agent-id",
						id,
						"--name",
						"stable",
						"--at-version",
						"1",
					])
					expect(made.exitCode, made.stderr).toBe(0)
					yield* fs.writeFileString(path.join(root, "environment.yaml"), "name: Cloud\n")
					yield* fs.writeFileString(
						path.join(root, "automation.yaml"),
						[
							"name: Report",
							"agent: {path: ./agent.yaml, profile: stable}",
							"environment_id: ./environment.yaml",
							"initial_events: [{type: user.message, content: [{type: text, text: Report}]}]",
						].join("\n"),
					)
					const saved = plan(yield* apply()).find((row) => row.file === "./automation.yaml")
					const read = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						saved?.id ?? "",
					])
					expect(read.exitCode, read.stderr).toBe(0)
					const automation = JSON.parse(read.stdout) as JsonAutomation
					expect(automation.agent).toEqual({ id, version: 1, profile: "stable" })
					const exported = yield* Effect.promise(() =>
						automationProjectFiles(automation, "https://api.test"),
					)
					expect(exported.files[exported.definitionFile]).toContain("profile: stable")
					expect(plan(yield* apply()).every((row) => row.action === "unchanged")).toBe(true)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("previews, applies and reconciles the four starter agents", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					for (const name of ["coding", "research", "shell", "plain"]) {
						const root = yield* fs.makeTempDirectoryScoped()
						yield* fs.copy(
							new URL("../../../examples/" + name, import.meta.url).pathname,
							path.join(root, "example"),
						)
						const apply = (flag: string) =>
							cli.run(
								[
									"apply",
									"--lock-file",
									path.join(root, "checkfu-lock.json"),
									flag,
									path.join(root, "example"),
								],
								{ fileSystem: NodeFileSystem.layer },
							)
						expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "create" }])
						expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "create" }])
						expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])
					}
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("applies and previews a workflow that maps literal dotted fields", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const graph = {
						start: "map",
						nodes: {
							map: {
								type: "transform",
								items: "{{trigger#/body/report.items}}",
								operation: {
									type: "map",
									fields: { "Report.Title": "{{trigger#/item/report.title}}" },
								},
								then: { out: "report", error: null },
							},
							report: { type: "end", result: "{{nodes#/map/output/0/Report.Title}}" },
						},
					} as const
					yield* fs.writeFileString(
						path.join(root, "report.yaml"),
						stringify({ type: "automation", name: "Format a report", ...graph }),
					)
					const [created] = plan(
						yield* cli.run(
							["apply", "--lock-file", path.join(root, "checkfu-lock.json"), "--yes", root],
							{
								fileSystem: NodeFileSystem.layer,
							},
						),
					)
					expect(created).toMatchObject({ file: "./report.yaml", action: "create" })
					const saved = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						created?.id ?? "",
					])
					expect(saved.exitCode, saved.stderr).toBe(0)
					const { start, nodes } = JSON.parse(saved.stdout) as JsonAutomation
					expect({ start, nodes }).toMatchObject(graph)
					const preview = yield* cli.run(["automations", "test"], {
						stdin: JSON.stringify({
							start,
							nodes,
							trigger: { body: { "report.items": [{ "report.title": "Quarterly review" }] } },
						}),
					})
					expect(preview.exitCode, preview.stderr).toBe(0)
					expect(JSON.parse(preview.stdout)).toMatchObject({
						verdict: "completed",
						result: "Quarterly review",
					})
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it.for([
		{
			name: "workflow script",
			guidePath: "../../docs/concepts/automations.mdx",
			toolUrl: "https://status.example.com/mcp",
		},
		{
			name: "five-minute CI watcher",
			guidePath: "../../docs/guides/wake-agent-on-ci-change.mdx",
			toolUrl: "https://mcp.example.com/mcp",
		},
	])("applies the documented $name with a declared Vault tool", async ({ guidePath, toolUrl }) => {
		const guide = await readFile(new URL(guidePath, import.meta.url), "utf8")
		const example = [...guide.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu)].find(([, text]) =>
			text?.includes("credential_id: vcrd_example"),
		)?.[1]
		expect(example).toBeDefined()
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const vault = yield* cli.run(["vaults", "create", "--display-name", "Status API"])
					expect(vault.exitCode, vault.stderr).toBe(0)
					const { id: vaultId } = JSON.parse(vault.stdout) as { id: string }
					const credential = yield* cli.run(
						["vaults:credentials", "create", "--vault-id", vaultId],
						{
							stdin: JSON.stringify({
								display_name: "Read status",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [toolUrl] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: "fixture-status-token",
								},
							}),
						},
					)
					expect(credential.exitCode, credential.stderr).toBe(0)
					const { id: credentialId } = JSON.parse(credential.stdout) as { id: string }
					let yaml = (example ?? "")
						.replace("vlt_example", vaultId)
						.replace("vcrd_example", credentialId)
					if (yaml.includes("agent_example")) {
						const agent = yield* cli.run([
							"agents",
							"create",
							"--name",
							"CI fixer",
							"--model",
							"fixture-model",
						])
						const environment = yield* cli.run([
							"environments",
							"create",
							"--name",
							"CI environment",
						])
						expect(agent.exitCode, agent.stderr).toBe(0)
						expect(environment.exitCode, environment.stderr).toBe(0)
						yaml = yaml
							.replace("agent_example", (JSON.parse(agent.stdout) as JsonAgent).id)
							.replace("env_example", (JSON.parse(environment.stdout) as JsonEnvironment).id)
					}
					const { type: _type, ...graph } = parseProjectDocument(yaml, "mapping").body
					yield* fs.writeFileString(
						path.join(root, "status.yaml"),
						stringify({
							type: "automation",
							name: "Status summary",
							...graph,
						}),
					)
					const lock = path.join(root, "checkfu-lock.json")
					const applied = plan(
						yield* cli.run(["apply", "--lock-file", lock, "--yes", root], {
							fileSystem: NodeFileSystem.layer,
						}),
					)
					expect(applied).toEqual([
						expect.objectContaining({ action: "create", file: "./status.yaml" }),
					])
					const retrieved = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						applied[0]?.id ?? "",
					])
					expect(retrieved.exitCode, retrieved.stderr).toBe(0)
					expect(JSON.parse(retrieved.stdout)).toMatchObject(graph)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("applies every published Automation recipe and executes the model-free transforms, join, and Sync", async () => {
		const guide = await readFile(
			new URL("../../docs/guides/automation-workflow-recipes.mdx", import.meta.url),
			"utf8",
		)
		const recipes = new Map(
			Array.from(guide.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu), ([, yaml], index) => [
				`./recipe-${index + 1}.yaml`,
				yaml ?? "",
			]),
		)
		expect(recipes.size).toBe(9)

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const toolCalls: Array<Schema.JsonObject> = []
					const cli = yield* makeTestServer(undefined, {
						typesafeKey: "fixture-key",
						workflowTool: {
							call: ({ request }) =>
								Effect.sync(() => {
									toolCalls.push(request.arguments)
									return { output: null }
								}),
						},
					}).pipe(Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture-model"))
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const options = { fileSystem: NodeFileSystem.layer }
					const lock = path.join(root, "checkfu-lock.json")
					const apply = (flag: string) =>
						cli.run(["apply", "--lock-file", lock, flag, root], options)
					const agent = yield* cli.run([
						"agents",
						"create",
						"--name",
						"Reviewer",
						"--model",
						"fixture-model",
					])
					const environment = yield* cli.run(["environments", "create", "--name", "Cloud"])
					expect(agent.exitCode, agent.stderr).toBe(0)
					expect(environment.exitCode, environment.stderr).toBe(0)
					const agentId = (JSON.parse(agent.stdout) as JsonAgent).id
					const environmentId = (JSON.parse(environment.stdout) as JsonEnvironment).id
					const vault = yield* cli.run(["vaults", "create", "--display-name", "Automation recipes"])
					const memory = yield* cli.run(["memory-stores", "create", "--name", "Durable lessons"])
					expect(vault.exitCode, vault.stderr).toBe(0)
					expect(memory.exitCode, memory.stderr).toBe(0)
					const { id: vaultId } = JSON.parse(vault.stdout) as { id: string }
					const { id: memoryId } = JSON.parse(memory.stdout) as { id: string }
					const credential = yield* cli.run(
						["vaults:credentials", "create", "--vault-id", vaultId],
						{
							stdin: JSON.stringify({
								display_name: "Recipe tools",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: ["https://tools.example.com/mcp"] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: "fixture-recipe-token",
								},
							}),
						},
					)
					expect(credential.exitCode, credential.stderr).toBe(0)
					const { id: credentialId } = JSON.parse(credential.stdout) as { id: string }
					const documents = new Map(
						Array.from(
							recipes,
							([file, yaml]) =>
								[
									file,
									parseProjectDocument(
										yaml
											.replaceAll("agent_sessions_recipe", agentId)
											.replaceAll("agent_recipe", agentId)
											.replaceAll("env_recipe", environmentId)
											.replaceAll("vlt_recipe", vaultId)
											.replaceAll("vcrd_recipe", credentialId)
											.replaceAll("mst_recipe", memoryId),
										"mapping",
									).body,
								] as const,
						),
					)
					for (const [file, document] of documents) {
						yield* fs.writeFileString(
							path.join(root, file),
							stringify({ type: "automation", ...document }),
						)
					}

					const preview = plan(yield* apply("--dry-run"))
					expect(preview).toHaveLength(recipes.size)
					expect(preview.every(({ action }) => action === "create")).toBe(true)
					const saved = plan(yield* apply("--yes"))
					expect(saved).toHaveLength(recipes.size)
					for (const { action, file, id } of saved) {
						expect(action).toBe("create")
						expect(id).toBeDefined()
						const response = yield* cli.run([
							"automations",
							"retrieve",
							"--automation-id",
							id ?? "",
						])
						expect(response.exitCode, response.stderr).toBe(0)
						const document = documents.get(file)
						const { start, nodes } = JSON.parse(response.stdout) as JsonAutomation
						expect({ start, nodes }).toEqual({ start: document?.start, nodes: document?.nodes })
					}
					const fireRecipe = (name: string, input: Schema.JsonObject, key: string) => {
						const recipe = saved.find(({ file }) => documents.get(file)?.name === name)
						expect(recipe?.id).toBeDefined()
						return cli
							.run([
								"automations",
								"run-with-input",
								"--automation-id",
								recipe?.id ?? "",
								"--idempotency-key",
								key,
								"--input",
								JSON.stringify(input),
							])
							.pipe(
								Effect.map((result) => {
									expect(result.exitCode, result.stderr).toBe(0)
									return result.stdout
								}),
								Effect.flatMap(
									Schema.decodeUnknownEffect(
										Schema.fromJsonString(Schema.toCodecJson(AutomationRunQueued)),
									),
								),
							)
					}

					const readRun = (id: string, branchId?: string) =>
						cli
							.run([
								"automation-runs",
								"retrieve",
								"--automation-run-id",
								id,
								...(branchId === undefined ? [] : ["--branch-id", branchId]),
							])
							.pipe(
								Effect.map((result) => {
									expect(result.exitCode, result.stderr).toBe(0)
									return result.stdout
								}),
								Effect.flatMap(
									Schema.decodeUnknownEffect(
										Schema.fromJsonString(Schema.toCodecJson(AutomationRunResource)),
									),
								),
								Effect.repeat({
									schedule: Schedule.spaced("20 millis"),
									times: 150,
									until: ({ status }) => status !== "queued" && status !== "running",
								}),
							)
					const noModelCalls = (run: typeof AutomationRunResource.Type) => {
						expect(run).toMatchObject({ status: "succeeded", session_id: null })
						expect(run.steps?.every(({ input_tokens }) => input_tokens === undefined)).toBe(true)
					}

					const runSync = fireRecipe(
						"Sync a changelog without AI",
						{
							items: [
								{ title: "Add filters", summary: "The list supports filtering." },
								{ title: "Fix uploads", summary: "File writes are faster." },
							],
						},
						"sync-from-yaml",
					)
					const started = yield* runSync
					expect((yield* runSync).id).toBe(started.id)
					const run = yield* readRun(started.id)
					noModelCalls(run)
					expect(run).toMatchObject({
						status: "succeeded",
						session_id: null,
						result: "Synced changelog entries.",
						steps: [
							{ node: "publish", exit: "out", tool_calls: 2 },
							{ node: "done", type: "end" },
						],
					})
					expect((yield* runSync).id).toBe(started.id)
					expect(toolCalls).toHaveLength(2)
					expect(toolCalls).toEqual(
						expect.arrayContaining([
							{ title: "Add filters", body: "The list supports filtering." },
							{ title: "Fix uploads", body: "File writes are faster." },
						]),
					)

					const selected = yield* fireRecipe(
						"Select and map ready entries",
						{
							entries: [
								{ id: 7, ready: true, labels: ["billing"], notes: "Discard this field" },
								{ id: 3, ready: false, labels: ["draft"] },
								{ id: 1, ready: true, labels: [] },
							],
						},
						"transform-from-yaml",
					)
					const transformed = yield* readRun(selected.id)
					noModelCalls(transformed)
					const mapped = [
						{ id: 7, labels: ["billing"] },
						{ id: 1, labels: [] },
					]
					expect(transformed).toMatchObject({
						result: JSON.stringify(mapped),
						steps: [
							{ node: "select", type: "transform", exit: "out" },
							{ node: "map", type: "transform", exit: "out", output: mapped },
							{ node: "done", type: "end" },
						],
					})

					const runJoin = fireRecipe(
						"Combine inventory and shipping checks",
						{ stock_status: "In stock", shipping_status: "Ships today" },
						"join-from-yaml",
					)
					const branched = yield* runJoin
					const joined = yield* readRun(branched.id)
					noModelCalls(joined)
					expect(joined).toMatchObject({
						result: "In stock and Ships today",
						steps: [
							{
								node: "checks",
								type: "parallel",
								exit: "out",
								branch_exits: { inventory: "out", shipping: "out" },
								output: {
									inventory: { status: "succeeded", result: "In stock" },
									shipping: { status: "succeeded", result: "Ships today" },
								},
							},
							{ node: "report", type: "end" },
						],
					})
					const inventory = joined.steps?.[0]?.branch_runs?.["inventory"]
					expect(inventory).toBeDefined()
					const traced = yield* readRun(branched.id, inventory ?? "")
					expect(traced.branch_steps).toMatchObject({
						branch_id: inventory,
						steps: [{ node: "check_inventory", type: "end", exit: null }],
					})
					expect(
						traced.branch_steps?.steps.every(({ input_tokens }) => input_tokens === undefined),
					).toBe(true)
					expect((yield* runJoin).id).toBe(branched.id)
					expect(toolCalls).toHaveLength(2)

					const unchanged = plan(yield* apply("--dry-run"))
					expect(unchanged).toHaveLength(recipes.size)
					expect(unchanged.every(({ action }) => action === "unchanged")).toBe(true)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("resolves run, parallel, each and batch steps from local project files", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lock = path.join(root, "checkfu-lock.json")
					const options = { fileSystem: NodeFileSystem.layer }
					const write = (file: string, body: unknown) =>
						fs.writeFileString(path.join(root, file), stringify(body))
					yield* write("agent.yaml", { type: "agent", name: "Reviewer", model: "fixture-model" })
					yield* write("environment.yaml", {
						type: "environment",
						name: "Workspace",
						config: { type: "cloud", networking: { type: "unrestricted" } },
					})
					yield* write("z-child.yaml", {
						type: "automation",
						name: "Child",
						start: "done",
						nodes: { done: { type: "end" } },
					})
					const parent = {
						type: "automation",
						name: "Parent",
						environment_id: "./environment.yaml",
						start: "one",
						nodes: {
							one: {
								type: "run",
								automation_id: "./z-child.yaml",
								then: { out: "both", error: null },
							},
							both: {
								type: "parallel",
								branches: {
									left: { automation_id: "./z-child.yaml" },
									right: { type: "inline", start: "right_done" },
								},
								then: { out: "every", error: null },
							},
							right_done: { type: "end" },
							every: {
								type: "each",
								items: "{{trigger.items}}",
								do: { type: "run", automation_id: "./z-child.yaml" },
								then: { out: "spread", error: null },
							},
							spread: {
								type: "batch",
								items: "{{trigger.items}}",
								agent: "./agent.yaml",
								prompt: "Review {{trigger.item}}",
								then: { out: null, error: null },
							},
						},
					}
					yield* write("a-parent.yaml", parent)
					const apply = (...flags: ReadonlyArray<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, root], options)
					const created = new Map(
						plan(yield* apply("--yes")).map((entry) => [entry.file, entry.id]),
					)
					const childId = created.get("./z-child.yaml")
					const agentId = created.get("./agent.yaml")
					expect(childId).toMatch(/^auto_/u)
					const record = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						created.get("./a-parent.yaml") ?? "",
					])
					expect(record.exitCode, record.stderr).toBe(0)
					expect(JSON.parse(record.stdout)).toMatchObject({
						nodes: {
							one: { automation_id: childId },
							both: { branches: { left: { automation_id: childId } } },
							every: { do: { automation_id: childId } },
							spread: { agent: { id: agentId, version: 1 } },
						},
					})
					expect(
						plan(yield* apply("--dry-run")).every(({ action }) => action === "unchanged"),
					).toBe(true)

					const exported = path.join(root, "exported")
					const roundTrip = Effect.fnUntraced(function* () {
						const run = yield* cli.run(["export", exported], options)
						expect(run.exitCode, run.stderr).toBe(0)
						const text = yield* fs.readFileString(path.join(exported, "automations/parent.yaml"))
						const exportedLock = path.join(exported, "checkfu-lock.json")
						const again = plan(
							yield* cli.run(
								["apply", "--lock-file", exportedLock, "--dry-run", exported],
								options,
							),
						)
						expect(again.every(({ action }) => action === "unchanged")).toBe(true)
						yield* fs.remove(exported, { recursive: true })
						return text
					})
					const text = yield* roundTrip()
					expect(text).toContain("automation_id: ../automations/child.yaml")
					expect(text).not.toContain(childId)
					expect(text).not.toContain(agentId)

					yield* write("z-child.yaml", {
						type: "automation",
						name: "Child",
						environment_id: "./environment.yaml",
						start: "back",
						nodes: {
							back: {
								type: "run",
								automation_id: created.get("./a-parent.yaml"),
								then: { out: null, error: null },
							},
						},
					})
					plan(yield* apply("--yes"))
					expect(yield* roundTrip()).toContain(`automation_id: ${childId}`)

					yield* write("a-parent.yaml", {
						...parent,
						nodes: {
							...parent.nodes,
							one: { ...parent.nodes.one, automation_id: "./a-parent.yaml" },
						},
					})
					const loop = yield* apply("--dry-run")
					expect(loop.exitCode).not.toBe(0)
					expect(loop.stderr).toContain("an automation cannot run itself by file")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("resolves Memory and Sessions steps from local project files", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lock = path.join(root, "checkfu-lock.json")
					const workflow = path.join(root, "record.yaml")
					const options = { fileSystem: NodeFileSystem.layer }
					yield* fs.writeFileString(
						path.join(root, "agent.yaml"),
						"type: agent\nname: Reviewer\nmodel: fixture-model\n",
					)
					yield* fs.writeFileString(
						path.join(root, "notes.yaml"),
						"type: memory_store\nname: Notes\n",
					)
					yield* fs.writeFileString(
						workflow,
						stringify({
							type: "automation",
							name: "Record recent Sessions",
							start: "recent",
							nodes: {
								recent: {
									type: "sessions",
									agent_id: "./agent.yaml",
									limit: 2,
									then: { out: "record", none: null, error: null },
								},
								record: {
									type: "memory",
									action: "write",
									memory_store_id: "./notes.yaml",
									path: "/recent.md",
									content: "{{nodes.recent.output.sessions.0.transcript}}",
									precondition: { type: "absent" },
									then: { out: "done", conflict: null, error: null },
								},
								done: { type: "end" },
							},
						}),
					)
					const apply = (flag: string) =>
						cli.run(["apply", "--lock-file", lock, flag, workflow], options)
					const applied = plan(yield* apply("--yes"))
					const created = new Map(applied.map((entry) => [entry.file, entry]))
					expect(applied.at(-1)).toMatchObject({ action: "create", file: "./record.yaml" })
					const record = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						created.get("./record.yaml")?.id ?? "",
					])
					expect(record.exitCode, record.stderr).toBe(0)
					expect(JSON.parse(record.stdout)).toMatchObject({
						nodes: {
							recent: { type: "sessions", agent_id: expect.stringMatching(/^agent_/u) },
							record: {
								type: "memory",
								memory_store_id: expect.stringMatching(/^(?:ms|mst|mstore|memstore)_/u),
							},
						},
					})
					expect(JSON.parse(record.stdout)).toMatchObject({
						nodes: {
							recent: { agent_id: created.get("./agent.yaml")?.id },
							record: { memory_store_id: created.get("./notes.yaml")?.id },
						},
					})
					expect(
						plan(yield* apply("--dry-run")).every(({ action }) => action === "unchanged"),
					).toBe(true)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("replays the original workflow agent file pins and applies the new Agent head", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lock = path.join(root, "checkfu-lock.json")
					const workflow = path.join(root, "workflows", "triage.yaml")
					const reviewer = path.join(root, "agents", "reviewer.yaml")
					const options = { fileSystem: NodeFileSystem.layer }
					const apply = ["apply", "--lock-file", lock, workflow]
					yield* fs.makeDirectory(path.dirname(workflow))
					yield* fs.makeDirectory(path.dirname(reviewer))
					yield* fs.writeFileString(reviewer, "name: Reviewer\nmodel: fixture-model\n")
					yield* fs.writeFileString(
						path.join(root, "agent.yaml"),
						"name: Default\nmodel: fixture-model\n",
					)
					yield* fs.writeFileString(path.join(root, "environment.yaml"), "name: Cloud\n")
					yield* fs.writeFileString(
						workflow,
						stringify({
							type: "automation",
							name: "Triage",
							agent: "../agent.yaml",
							environment_id: "../environment.yaml",
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Review" }] },
							],
							start: "review",
							nodes: {
								review: {
									type: "agent",
									agent: "../agents/reviewer.yaml",
									then: { done: "confirm", needs_action: null, error: null },
								},
								confirm: { type: "agent", agent: { path: "../agents/reviewer.yaml", version: 1 } },
							},
						}),
					)
					const preview = plan(yield* cli.run([...apply, "--dry-run"], options))
					expect(preview.map(({ file, action }) => [file, action])).toContainEqual([
						"./agents/reviewer.yaml",
						"create",
					])
					expect(preview.at(-1)).toMatchObject({
						file: "./workflows/triage.yaml",
						action: "create",
					})
					const requests: Array<{ id: string; key: string | null; nodes: unknown }> = []
					const execute = (loseResponse: boolean) =>
						cli.run([...apply, "--yes"], {
							...options,
							interceptFetch: async (next, request) => {
								if (
									request.method !== "POST" ||
									new URL(request.url).pathname !== "/v1/automations"
								) {
									return next(request)
								}
								const { nodes } = (await request.clone().json()) as { nodes: unknown }
								const response = await next(request)
								expect(response.status).toBe(201)
								const { id } = (await response.clone().json()) as { id: string }
								requests.push({ id, key: request.headers.get("idempotency-key"), nodes })
								if (loseResponse) {
									throw new Error("lost Automation create response")
								}
								return response
							},
						})
					const lost = yield* execute(true)
					expect(lost.exitCode, lost.stderr).toBe(RETRY_EXIT_CODE)
					const pending = yield* Schema.decodeEffect(ProjectLockfile)(
						yield* fs.readFileString(lock),
					)
					const reviewerId = pending.resources["./agents/reviewer.yaml"]?.id
					expect(reviewerId).toBeDefined()
					const pin = { type: "agent", id: reviewerId, version: 1 }
					expect(requests[0]).toMatchObject({
						key: expect.any(String),
						nodes: { review: { agent: pin }, confirm: { agent: pin } },
					})
					expect(pending.pending_creates?.["./workflows/triage.yaml"]).toMatchObject({
						dependencies: {
							node_agents: { "./agents/reviewer.yaml": { id: reviewerId, version: 1 } },
						},
					})
					yield* fs.writeFileString(
						reviewer,
						"name: Reviewer\nmodel: fixture-model\nsystem: Updated\n",
					)
					const replay = plan(yield* execute(false))
					expect(requests).toHaveLength(2)
					expect(requests[1]).toEqual(requests[0])
					const saved = replay.at(-1)
					expect(saved).toMatchObject({ file: "./workflows/triage.yaml", id: requests[0]?.id })
					const readback = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						saved?.id ?? "",
					])
					expect(readback.exitCode, readback.stderr).toBe(0)
					expect(JSON.parse(readback.stdout)).toMatchObject({
						nodes: { review: { agent: { ...pin, version: 2 } }, confirm: { agent: pin } },
					})
					let reviewerReads = 0
					const settled = yield* cli.run([...apply, "--yes"], {
						...options,
						interceptFetch: (next, request) => {
							if (
								request.method === "GET" &&
								new URL(request.url).pathname === `/v1/agents/${reviewerId}`
							) {
								reviewerReads += 1
							}
							return next(request)
						},
					})
					expect(plan(settled).every(({ action }) => action === "unchanged")).toBe(true)
					// Apply reads the Agent when planning and rechecks it once before using it.
					expect(reviewerReads).toBe(2)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("prunes only what a batch step does not use", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lock = path.join(root, "checkfu-lock.json")
					const options = { fileSystem: NodeFileSystem.layer }
					const apply = (...flags: Array<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, root], options)
					const files = {
						"used-agent.yaml": { type: "agent", name: "Used", model: "fixture-model" },
						"used-environment.yaml": { type: "environment", name: "Used" },
						"unused-agent.yaml": { type: "agent", name: "Unused", model: "fixture-model" },
						"unused-environment.yaml": { type: "environment", name: "Unused" },
					}
					type File = keyof typeof files
					const write = (file: File) =>
						fs.writeFileString(path.join(root, file), stringify(files[file]))
					yield* Effect.forEach(Object.keys(files) as Array<File>, write)
					const ids = new Map(plan(yield* apply("--yes")).map(({ file, id }) => [file, id]))
					const archived = Effect.gen(function* () {
						const listed = yield* Effect.forEach(["agents", "environments"], (kind) =>
							cli.run([kind, "list", "--include-archived", "true"]),
						)
						return listed.flatMap(({ stdout }) =>
							(
								JSON.parse(stdout) as {
									readonly data: ReadonlyArray<{ id: string; archived_at: string | null }>
								}
							).data.flatMap(({ id, archived_at }) =>
								archived_at === null
									? []
									: [...ids].flatMap(([file, known]) => (known === id ? [file] : [])),
							),
						)
					})
					yield* fs.writeFileString(
						path.join(root, "batch.yaml"),
						stringify({
							type: "automation",
							name: "Batch",
							start: "spread",
							nodes: {
								spread: {
									type: "batch",
									items: "{{trigger.items}}",
									agent: { type: "agent", id: ids.get("./used-agent.yaml"), version: 1 },
									environment_id: ids.get("./used-environment.yaml"),
									prompt: "Review {{trigger.item}}",
									then: { out: null, error: null },
								},
							},
						}),
					)
					plan(yield* apply("--yes"))
					yield* Effect.forEach(Object.keys(files), (file) => fs.remove(path.join(root, file)))
					const refused = yield* apply("--yes", "--prune")
					expect(refused.exitCode).not.toBe(0)
					expect(
						/^Error: (.+): Automation dependencies in \.\/batch\.yaml must be resolved/u
							.exec(refused.stderr)?.[1]
							?.split(", ")
							.sort(),
					).toEqual(["./used-agent.yaml", "./used-environment.yaml"])
					expect(yield* archived).toEqual([])

					yield* write("used-agent.yaml")
					yield* write("used-environment.yaml")
					plan(yield* apply("--yes", "--prune"))
					expect((yield* archived).sort()).toEqual([
						"./unused-agent.yaml",
						"./unused-environment.yaml",
					])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it.for(["serial", "parallel"] as const)(
		"preserves the child and its environment when a %s workflow refers to them",
		async (kind) => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const cli = yield* makeProjectTestServer()
						const fs = yield* FileSystem.FileSystem
						const path = yield* Path.Path
						const root = yield* fs.makeTempDirectoryScoped()
						const lock = path.join(root, "checkfu-lock.json")
						const options = { fileSystem: NodeFileSystem.layer }
						const apply = (...flags: Array<string>) =>
							cli.run(["apply", "--lock-file", lock, ...flags, root], options)
						const resource = <T>(result: CliRunResult) => {
							expect(result.exitCode, result.stderr).toBe(0)
							return JSON.parse(result.stdout) as T
						}
						const agent = resource<JsonAgent>(
							yield* cli.run(["agents", "create", "--name", "Agent", "--model", "fixture-model"]),
						)
						const environment = resource<JsonEnvironment>(
							yield* cli.run(["environments", "create", "--name", "Default workspace"]),
						)
						const defaults = {
							type: "automation",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [{ type: "user.message", content: [{ type: "text", text: "Run" }] }],
						}
						const workspaceFile = path.join(root, "workspace.yaml")
						const childFile = path.join(root, "child.yaml")
						yield* fs.writeFileString(
							workspaceFile,
							stringify({ type: "environment", name: "Child workspace" }),
						)
						const workspace = plan(yield* apply("--yes"))[0]?.id
						expect(workspace).toBeDefined()
						yield* fs.writeFileString(
							childFile,
							stringify({
								...defaults,
								name: "Child",
								start: "agent",
								nodes: { agent: { type: "agent", environment_id: workspace } },
							}),
						)
						const child = plan(yield* apply("--yes")).find(
							({ file }) => file === "./child.yaml",
						)?.id
						expect(child).toBeDefined()
						yield* fs.writeFileString(
							path.join(root, "parent.yaml"),
							stringify({
								...defaults,
								name: "Parent",
								start: "child",
								nodes: {
									child:
										kind === "parallel"
											? {
													type: "parallel",
													branches: {
														prepare: { automation_id: child },
														confirm: { automation_id: child },
													},
													then: { out: "done", error: null },
												}
											: { type: "run", automation_id: child, then: { out: "done", error: null } },
									done: { type: "end" },
								},
							}),
						)
						expect(plan(yield* apply("--yes"))).toContainEqual(
							expect.objectContaining({ file: "./parent.yaml", action: "create" }),
						)
						yield* fs.remove(childFile)
						yield* fs.remove(workspaceFile)
						const removal = yield* apply("--yes", "--prune")
						expect(removal.exitCode).not.toBe(0)
						expect(removal.stderr).toContain("Automation dependencies in ./parent.yaml")
						expect(removal.stderr).toContain("Automation dependencies in ./child.yaml")
						const childRemote = resource<JsonAutomation>(
							yield* cli.run(["automations", "retrieve", "--automation-id", child ?? ""]),
						)
						const workspaceRemote = resource<JsonEnvironment>(
							yield* cli.run(["environments", "retrieve", "--environment-id", workspace ?? ""]),
						)
						expect(childRemote.archived_at).toBeNull()
						expect(workspaceRemote.archived_at).toBeNull()
					}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
				),
			)
		},
	)

	it("runs the documented incoming gate commands with their published graph", async () => {
		const guide = await readFile(
			new URL("../../docs/guides/gate-incoming-automation.mdx", import.meta.url),
			"utf8",
		)
		const yaml = guide.match(/^```yaml\n([\s\S]*?)^```$/mu)?.[1] ?? ""
		const graph = parseProjectDocument(yaml, "mapping").body
		const shell = guide.match(/^```sh\n([\s\S]*?)^```$/mu)?.[1] ?? ""
		const commands = [
			...shell
				.replaceAll("\\\n", " ")
				.trim()
				.split(/\n\s*\n/u),
			...Array.from(guide.matchAll(/`(checkfu [^`]+)`/gu), ([, command]) => command ?? ""),
		]
		expect(commands).toHaveLength(4)
		const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
		const judged: Array<unknown> = []
		const network: typeof fetch = async (input, init) => {
			const { state } = (await new Request(input, init).json()) as { state: unknown }
			judged.push(state)
			return Response.json({
				answers: { answer: { type: "noul", noul: 0.98 } },
				usage: { input_tokens: 15 },
			})
		}
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* Effect.acquireRelease(
						Effect.sync(makeProviderCredentialTestStore),
						(store) => Effect.sync(store.close),
					)
					const cli = yield* makeTestServer(undefined, {
						typesafeKey: "workflow-documentation-fixture",
						systemOneNetwork: network,
					}).pipe(
						Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture-model"),
						Effect.provideService(ProviderCredentialRegistry, store.registry),
					)
					const json = (result: CliRunResult) => {
						expect(result.exitCode, result.stderr).toBe(0)
						return decodeJson(result.stdout)
					}
					const agent = json(
						yield* cli.run(["agents", "create", "--name", "Reviewer", "--model", "fixture-model"]),
					) as JsonAgent
					const environment = json(
						yield* cli.run(["environments", "create", "--name", "Cloud"]),
					) as JsonEnvironment
					const variables = new Map([
						["$AGENT_ID", agent.id],
						["$ENVIRONMENT_ID", environment.id],
					])
					const runExample = (source: string) => {
						const [binary, ...args] = Array.from(
							source.matchAll(/"([^"]*)"|'([^']*)'|[^\s"']+/gu),
							([token, double, single]) => double ?? single ?? token,
						)
						expect(binary).toBe("checkfu")
						return cli.run(
							args.map((arg) => variables.get(arg) ?? arg),
							{ files: { "nodes.yaml": stringify(graph["nodes"]) } },
						)
					}

					expect(json(yield* runExample(commands[0]!))).toMatchObject({
						verdict: "agent",
						text: "Review https://example.com/issues/42. The gate answered yes.",
						steps: [
							{ node: "opened", exit: "case_1" },
							{ node: "worth", exit: "yes", probabilities: { yes: 0.98 } },
							{ node: "agent" },
						],
					})
					expect(judged).toEqual(["Cannot sign in"])
					expect(json(yield* cli.run(["sessions", "list"]))).toMatchObject({ data: [] })
					const created = json(yield* runExample(commands[1]!)) as JsonAutomation
					expect(created).toMatchObject(graph)
					variables.set("$AUTOMATION_ID", created.id)
					expect(json(yield* runExample(commands[2]!))).toMatchObject({ data: [] })
					expect(json(yield* runExample(commands[3]!))).toMatchObject({ data: [] })
				}),
			),
		)
	})

	it("shows a selected HTTP iteration item from a YAML step Preview", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const result = yield* cli.run(["automations", "test"], {
						stdin: stringify({
							start: "publish",
							nodes: {
								publish: {
									type: "each",
									items: "{{trigger.body.items}}",
									do: {
										type: "http",
										method: "POST",
										url: "https://example.com/reports/{{trigger.item.report.quarter}}",
										body: "{{trigger.item.report}}",
										headers: { "x-review": "{{trigger.item.reference}}" },
									},
									then: { out: null, error: null },
								},
							},
							trigger: {
								body: {
									items: [
										{ report: { quarter: 3 } },
										{ report: { quarter: 4 }, reference: "private-cli-header" },
									],
								},
							},
							step: { node: "publish", item: 2 },
						}),
					})
					expect(result.exitCode, result.stderr).toBe(0)
					expect(JSON.parse(result.stdout)).toMatchObject({
						verdict: "waiting",
						http_request: {
							method: "POST",
							url: "https://example.com/reports/4",
							header_names: ["x-review"],
							body: '{"quarter":4}',
							item: { number: 2, count: 2 },
						},
					})
					expect(result.stdout).not.toContain("private-cli-header")
				}),
			),
		))

	it("validates an OpenAPI mapping and shows a selected tool item from YAML", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const url = "https://tools.example.com"
					const vault = yield* cli.run(["vaults", "create", "--display-name", "Issue tracker"])
					expect(vault.exitCode, vault.stderr).toBe(0)
					const { id: vaultId } = JSON.parse(vault.stdout) as { id: string }
					const credential = yield* cli.run(
						["vaults:credentials", "create", "--vault-id", vaultId],
						{
							stdin: JSON.stringify({
								auth: {
									type: "static_secret",
									token: "openapi-preview-fixture",
									scope: { match: "prefix", targets: [url] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								},
							}),
						},
					)
					expect(credential.exitCode, credential.stderr).toBe(0)
					const { id: credentialId } = JSON.parse(credential.stdout) as { id: string }
					const result = yield* cli.run(["automations", "test"], {
						stdin: stringify({
							...openApiPreviewGraph(url, vaultId, credentialId),
							trigger: { body: { id: { number: 42 } } },
							step: { node: "update" },
						}),
					})
					expect(result.exitCode).toBe(FAILURE_EXIT_CODE)
					const { error } = JSON.parse(result.stdout) as { error: { message: string } }
					expect(result.stderr).toBe(
						`Error: The test failed at step update: tool_arguments_invalid: ${error.message}\n`,
					)
					expect(JSON.parse(result.stdout)).toMatchObject({
						verdict: "failed",
						action: { node: "update", arguments: { path: { id: { number: 42 } } } },
						error: { type: "tool_arguments_invalid" },
					})
					const selected = yield* cli.run(["automations", "test"], {
						stdin: stringify({
							...openApiEachPreviewGraph(url, vaultId, credentialId),
							trigger: { body: { items: [{ id: 41 }, { id: 42 }] } },
							step: { node: "update", item: 2 },
						}),
					})
					expect(selected.exitCode, selected.stderr).toBe(0)
					expect(JSON.parse(selected.stdout)).toMatchObject({
						verdict: "waiting",
						action: { arguments: { path: { id: 42 } }, item: { number: 2, count: 2 } },
						http_request: {
							url: `${url}/issues/42`,
							method: "POST",
							item: { number: 2, count: 2 },
						},
					})
				}),
			),
		)
	})

	it("shows the rendered Model prompt from a YAML step Preview", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* Effect.acquireRelease(
						Effect.sync(makeProviderCredentialTestStore),
						(store) => Effect.sync(store.close),
					)
					const cli = yield* makeProjectTestServer().pipe(
						Effect.provideService(ProviderCredentialRegistry, store.registry),
					)
					const credential = yield* cli.run(["provider-credentials", "create"], {
						stdin: JSON.stringify({
							provider: "openrouter",
							display_name: "Review models",
							key: "preview-model-fixture",
						}),
					})
					expect(credential.exitCode, credential.stderr).toBe(0)
					const { id } = JSON.parse(credential.stdout) as { id: string }
					const result = yield* cli.run(["automations", "test"], {
						stdin: stringify({
							start: "summarize",
							nodes: {
								summarize: {
									type: "model",
									model: "openai/gpt-4o-mini",
									provider_credential_id: id,
									prompt: "Summarize {{trigger.body.title}}.",
									then: { out: null, error: null },
								},
							},
							trigger: { body: { title: "quarterly results" } },
							step: { node: "summarize" },
						}),
					})
					expect(result.exitCode, result.stderr).toBe(0)
					expect(JSON.parse(result.stdout)).toMatchObject({
						verdict: "waiting",
						model_prompt: "Summarize quarterly results.",
						steps: [{ type: "model", exit: null }],
					})
				}),
			),
		))

	it("creates and previews a workflow from a node file and applies an atomic graph replacement", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const tmp = yield* fs.makeTempDirectoryScoped()
					const nodesFile = path.join(tmp, "nodes.yaml")
					const options = { fileSystem: NodeFileSystem.layer }
					const nodes = {
						gate: {
							type: "if",
							cases: [
								{
									when: { all: [{ value: "{{trigger.body.action}}", op: "equals", to: "opened" }] },
									then: "agent",
								},
							],
							else: null,
						},
						agent: { type: "agent" },
					}
					yield* fs.writeFileString(nodesFile, stringify(nodes))
					const preview = yield* cli.run(
						[
							"automations",
							"test",
							"--start",
							"gate",
							"--nodes",
							`@${nodesFile}`,
							"--trigger",
							'{"body":{"action":"opened"}}',
						],
						options,
					)
					expect(preview.exitCode, preview.stderr).toBe(0)
					expect(JSON.parse(preview.stdout)).toMatchObject({
						verdict: "agent",
						steps: [{ node: "gate", exit: "case_1" }, { type: "agent" }],
					})
					const agent = JSON.parse(
						(yield* cli.run(["agents", "create", "--name", "Reviewer", "--model", "fixture-model"]))
							.stdout,
					) as { id: string }
					const env = JSON.parse(
						(yield* cli.run(["environments", "create", "--name", "Cloud"])).stdout,
					) as { id: string }
					const initial = {
						type: "user.message",
						content: [{ type: "text", text: "Review this event." }],
					}
					const create = yield* cli.run(
						[
							"automations",
							"create",
							"--name",
							"Triage",
							"--agent",
							agent.id,
							"--environment-id",
							env.id,
							"--start",
							"gate",
							"--nodes",
							`@${nodesFile}`,
							"--initial-event",
							JSON.stringify(initial),
						],
						options,
					)
					expect(create.exitCode, create.stderr).toBe(0)
					const id = (JSON.parse(create.stdout) as { id: string }).id
					const saved = yield* cli.run(["automations", "retrieve", "--automation-id", id])
					expect(JSON.parse(saved.stdout)).toMatchObject({ start: "gate", nodes })
					const project = yield* Effect.promise(() =>
						automationProjectFiles(
							JSON.parse(saved.stdout) as JsonAutomation,
							"http://localhost:1337",
						),
					)
					for (const [file, source] of Object.entries(project.files)) {
						const target = path.join(root, file)
						yield* fs.makeDirectory(path.dirname(target), { recursive: true })
						yield* fs.writeFileString(target, source)
					}
					const apply = (flag: string) =>
						cli.run(
							["apply", "--lock-file", path.join(root, "checkfu-lock.json"), flag, root],
							options,
						)
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged", id }])
					const target = path.join(root, project.definitionFile)
					const parsed = parseProjectDocument(yield* fs.readFileString(target), "mapping")
					expect(parsed.body).toMatchObject({ start: "gate", nodes })
					const platform_triggers = [
						{ event: "memory_store.created", dedupe: "{{trigger.body.resource.id}}" },
					]
					const polling = {
						url: "https://poll.example.com/feed",
						every_seconds: 86_400,
						cursor_parameter: "after",
					}
					yield* fs.writeFileString(
						target,
						stringify({
							...parsed.body,
							type: "automation",
							platform_triggers,
							polling,
							nodes: {
								...nodes,
								gate: {
									...nodes.gate,
									cases: [{ ...nodes.gate.cases[0], then: null }],
									else: "agent",
								},
							},
						}),
					)
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{ action: "update", id, fields: ["nodes", "platform_triggers", "polling"] },
					])
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update", id }])
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged", id }])
					const updated = yield* cli.run(["automations", "retrieve", "--automation-id", id])
					expect(JSON.parse(updated.stdout)).toMatchObject({ platform_triggers, polling })
					const { start: _start, nodes: _nodes, ...simple } = parsed.body
					yield* fs.writeFileString(target, stringify({ ...simple, type: "automation" }))
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update", id }])
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged", id }])
					const reset = yield* cli.run(["automations", "retrieve", "--automation-id", id])
					expect(JSON.parse(reset.stdout)).not.toHaveProperty("platform_triggers")
					expect(JSON.parse(reset.stdout)).not.toHaveProperty("polling")
				}).pipe(Effect.provide([NodeFileSystem.layer, Path.layer])),
			),
		)
	})

	it("reconciles authored memory stores and vaults with configuration guards", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer(true)
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lockFile = path.join(root, "checkfu-lock.json")
					const storeFile = path.join(root, "memory_store.yaml")
					const vaultFile = path.join(root, "vault.yaml")
					const fileSystem = NodeFileSystem.layer
					const help = yield* cli.run(["apply", "--help"], { env: {} })
					expect(help.exitCode).toBe(0)
					expect(help.stdout).toContain("Memory Store")
					expect(help.stdout).toContain("Vault, Webhook, Budget, and Channel definitions")
					expect(help.stdout).toContain("checkfu apply . --dry-run")
					expect(help.stdout).toContain("name and model between two --- lines")
					expect(help.stdout).toContain(
						"Archive tracked Agents, Environments, Automations, and Budgets, delete tracked Webhooks",
					)
					const savedWrites: Array<string> = []
					const apply = (...flags: ReadonlyArray<string>) =>
						cli.run(["apply", "--lock-file", lockFile, ...flags, root], {
							fileSystem,
							interceptFetch: async (next, request) => {
								const response = await next(request)
								if (request.method === "POST" && response.ok) {
									savedWrites.push(new URL(request.url).pathname)
								}
								return response
							},
						})

					yield* fs.writeFileString(
						storeFile,
						"name: Notes\ndescription: Personal notes\nmetadata: {'10': ten, '2': two, type: openapi_toolset, document: notes, source: engineering, obsolete: remove}\n",
					)
					yield* fs.writeFileString(
						vaultFile,
						"display_name: Research\nmetadata: {'2': two, '10': ten, type: openapi_toolset, document: readings, source: research, obsolete: remove}\n",
					)
					expect(plan(yield* apply("--dry-run")).map(({ action }) => action)).toEqual([
						"create",
						"create",
					])
					expect(plan(yield* apply("--yes")).map(({ action }) => action)).toEqual([
						"create",
						"create",
					])
					const first = yield* Schema.decodeEffect(ProjectLockfile)(
						yield* fs.readFileString(lockFile),
					)
					const store = first.resources["./memory_store.yaml"]!
					const vault = first.resources["./vault.yaml"]!
					expect(Object.keys(store).toSorted()).toEqual(["hash", "id", "kind"])
					expect(Object.keys(vault).toSorted()).toEqual(["hash", "id", "kind"])
					expect(plan(yield* apply("--dry-run")).map(({ action }) => action)).toEqual([
						"unchanged",
						"unchanged",
					])

					yield* fs.writeFileString(
						storeFile,
						"name: Shared Notes\nmetadata: {'2': two, '10': ten, type: openapi_toolset, document: notes, source: docs}\n",
					)
					yield* fs.writeFileString(
						vaultFile,
						"display_name: Research\nmetadata: {'10': ten, '2': two, type: openapi_toolset, document: readings, source: docs}\n",
					)
					expect(plan(yield* apply("--yes")).map(({ action }) => action)).toEqual([
						"update",
						"update",
					])
					expect(savedWrites.toSorted()).toEqual([
						"/v1/memory_stores",
						`/v1/memory_stores/${store.id}`,
						"/v1/vaults",
						`/v1/vaults/${vault.id}`,
					])
					const stale = yield* cli.run([
						"memory-stores",
						"update",
						"--memory-store-id",
						store.id,
						"--description",
						"Stale",
						"--precondition",
						JSON.stringify({ type: "configuration_sha256", configuration_sha256: store.hash }),
					])
					expect(stale.exitCode).not.toBe(0)
					expect(stale.stderr).toContain("configuration changed")
					const memory = yield* cli.run([
						"memory-stores",
						"retrieve",
						"--memory-store-id",
						store.id,
					])
					expect(JSON.parse(memory.stdout)).toMatchObject({ name: "Shared Notes", description: "" })
					expect((JSON.parse(memory.stdout) as { readonly metadata: unknown }).metadata).toEqual({
						"2": "two",
						"10": "ten",
						type: "openapi_toolset",
						document: "notes",
						source: "docs",
					})

					const vaultResult = yield* cli.run(["vaults", "retrieve", "--vault-id", vault.id])
					expect(JSON.parse(vaultResult.stdout)).toMatchObject({ display_name: "Research" })
					expect(
						(JSON.parse(vaultResult.stdout) as { readonly metadata: unknown }).metadata,
					).toEqual({
						"2": "two",
						"10": "ten",
						type: "openapi_toolset",
						document: "readings",
						source: "docs",
					})
					const staleVault = yield* cli.run([
						"vaults",
						"update",
						"--vault-id",
						vault.id,
						"--display-name",
						"Stale",
						"--precondition",
						JSON.stringify({ type: "configuration_sha256", configuration_sha256: vault.hash }),
					])
					expect(staleVault.exitCode).not.toBe(0)
					expect(staleVault.stderr).toContain("configuration changed")

					const automationFile = path.join(root, "automation.yaml")
					yield* fs.writeFileString(
						path.join(root, "agent.yaml"),
						"name: Reporter\nmodel: fixture-model\n",
					)
					yield* fs.writeFileString(path.join(root, "environment.yaml"), "name: Cloud\n")
					yield* fs.writeFileString(
						automationFile,
						[
							"name: Report",
							"agent: ./agent.yaml",
							"environment_id: ./environment.yaml",
							"initial_events: [{type: user.message, content: [{type: text, text: 'Draft a report.'}]}]",
							"schedule: {type: cron, expression: '0 9 * * *', timezone: UTC}",
							"vault_ids: [./vault.yaml]",
							"resources: [{type: memory_store, memory_store_id: ./memory_store.yaml}]",
							"start: read",
							"nodes:",
							"  read:",
							"    type: each",
							"    items: '{{trigger.body.entries}}'",
							"    do: {type: memory, action: read, memory_store_id: ./memory_store.yaml, path: '{{trigger.item.path}}'}",
							"    then: {out: done, error: null}",
							"  done: {type: end}",
						].join("\n"),
					)
					const committed: Array<string> = []
					const lost = yield* cli.run(["apply", "--yes", "--lock-file", lockFile, root], {
						fileSystem,
						interceptFetch: async (next, request) => {
							const response = await next(request)
							if (
								request.method === "POST" &&
								new URL(request.url).pathname === "/v1/automations"
							) {
								expect(response.status).toBe(201)
								const { id } = (await response.json()) as { id: string }
								committed.push(id)
								throw new Error("lost automation create response")
							}
							return response
						},
					})
					expect(lost.exitCode, lost.stderr).toBe(RETRY_EXIT_CODE)
					const pending = yield* Schema.decodeEffect(ProjectLockfile)(
						yield* fs.readFileString(lockFile),
					)
					expect(pending.pending_creates?.["./automation.yaml"]).toMatchObject({
						dependencies: {
							attachments: { "./memory_store.yaml": store.id, "./vault.yaml": vault.id },
						},
					})
					const created = plan(yield* apply("--yes"))
					const automation = created.find((row) => row.file === "./automation.yaml")
					expect(automation?.action).toBe("create")
					expect(committed).toEqual([automation?.id])
					const deployment = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						automation!.id!,
					])
					expect(JSON.parse(deployment.stdout)).toMatchObject({
						vault_ids: [vault.id],
						resources: [{ type: "memory_store", memory_store_id: store.id }],
						nodes: { read: { type: "each", do: { type: "memory", memory_store_id: store.id } } },
					})
					yield* fs.remove(vaultFile)
					yield* fs.remove(storeFile)
					yield* fs.remove(automationFile)
					const blocked = yield* apply("--prune", "--force", "--yes")
					expect(blocked.exitCode).not.toBe(0)
					for (const command of [
						`checkfu vaults archive --vault-id ${vault.id}`,
						`checkfu memory-stores archive --memory-store-id ${store.id}`,
					]) {
						expect(blocked.stderr).toContain(command)
					}
					const activeVault = yield* cli.run(["vaults", "retrieve", "--vault-id", vault.id])
					expect(JSON.parse(activeVault.stdout)).toMatchObject({ archived_at: null })
					const activeStore = yield* cli.run([
						"memory-stores",
						"retrieve",
						"--memory-store-id",
						store.id,
					])
					expect(JSON.parse(activeStore.stdout)).toMatchObject({ archived_at: null })
					const archivedVault = yield* cli.run(["vaults", "archive", "--vault-id", vault.id])
					expect(archivedVault.exitCode, archivedVault.stderr).toBe(0)
					expect(blocked.stderr).toContain(
						"If an Automation still uses it, first change it and apply without --prune, or run `checkfu automations archive --automation-id <id>`.",
					)
					const archivedAutomation = yield* cli.run([
						"automations",
						"archive",
						"--automation-id",
						automation!.id!,
					])
					expect(archivedAutomation.exitCode, archivedAutomation.stderr).toBe(0)
					const archivedStore = yield* cli.run([
						"memory-stores",
						"archive",
						"--memory-store-id",
						store.id,
					])
					expect(archivedStore.exitCode, archivedStore.stderr).toBe(0)
					expect(plan(yield* apply("--prune", "--yes"))).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ file: "./vault.yaml", id: vault.id, action: "forget" }),
							expect.objectContaining({
								file: "./memory_store.yaml",
								id: store.id,
								action: "forget",
							}),
							expect.objectContaining({
								file: "./automation.yaml",
								id: automation!.id!,
								action: "forget",
							}),
						]),
					)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("settles an automation whose repositories are written as a clone or browser address", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					yield* fs.writeFileString(
						path.join(root, "agent.yaml"),
						"name: Reporter\nmodel: fixture-model\n",
					)
					yield* fs.writeFileString(path.join(root, "environment.yaml"), "name: Cloud\n")
					yield* fs.writeFileString(
						path.join(root, "automation.yaml"),
						[
							"name: Report",
							"agent: ./agent.yaml",
							"environment_id: ./environment.yaml",
							"initial_events: [{type: user.message, content: [{type: text, text: 'Draft a report.'}]}]",
							"resources: [{type: github_repository, url: 'https://github.com/acme/api.git'}]",
							"start: write",
							"nodes:",
							"  write:",
							"    type: agent",
							"    resources: [{type: github_repository, url: 'https://github.com/acme/web/'}]",
						].join("\n"),
					)
					const apply = cli.run(
						["apply", "--yes", "--lock-file", path.join(root, "checkfu-lock.json"), root],
						{ fileSystem: NodeFileSystem.layer },
					)
					const automation = plan(yield* apply).find(({ file }) => file === "./automation.yaml")
					expect(automation?.action).toBe("create")
					const saved = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						automation?.id ?? "",
					])
					expect(JSON.parse(saved.stdout)).toMatchObject({
						resources: [{ url: "https://github.com/acme/api" }],
						nodes: { write: { resources: [{ url: "https://github.com/acme/web" }] } },
					})
					expect(plan(yield* apply).map(({ action }) => action)).toEqual([
						"unchanged",
						"unchanged",
						"unchanged",
					])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("settles an agent whose OpenAPI toolset is read from a document, with no new version on the next apply", async () => {
		const billing = {
			openapi: "3.1.0",
			info: { title: "Billing", version: "1" },
			servers: [{ url: "https://billing.example.com/v1" }],
			paths: {
				"/invoices/{id}": {
					get: {
						operationId: "getInvoice",
						parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
						responses: { "200": { description: "ok" } },
					},
				},
			},
		}
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer().pipe(
						Effect.provideService(OpenApiDocumentFetch, async () => Response.json(billing)),
					)
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lock = path.join(root, "checkfu-lock.json")
					yield* fs.makeDirectory(path.join(root, "agents"))
					const tools = [
						{ type: "openapi_toolset", name: "inline", document: billing },
						{
							type: "openapi_toolset",
							name: "remote",
							document_url: "https://billing.example.com/openapi.json",
							include: { operations: ["getInvoice"] },
						},
					]
					const billingDefinition = {
						name: "Billing",
						model: "fixture-model",
						replies_only: true,
						tools,
					}
					yield* fs.writeFileString(
						path.join(root, "agents", "billing.md"),
						`---\n${stringify(billingDefinition)}---\n\nAnswer.\n`,
					)
					const apply = (...flags: Array<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, root], {
							fileSystem: NodeFileSystem.layer,
						})
					expect(plan(yield* apply("--yes"))).toMatchObject([
						{ file: "./agents/billing.md", action: "create" },
					])
					const writes: Array<string> = []
					const again = yield* cli.run(["apply", "--lock-file", lock, "--yes", root], {
						fileSystem: NodeFileSystem.layer,
						interceptFetch: (next, request) => {
							if (request.method !== "GET") {
								writes.push(`${request.method} ${new URL(request.url).pathname}`)
							}
							return next(request)
						},
					})
					expect(plan(again)).toMatchObject([{ file: "./agents/billing.md", action: "unchanged" }])
					expect(writes).toEqual([])
					billing.paths["/invoices/{id}"].get.operationId = "readInvoice"
					yield* fs.writeFileString(
						path.join(root, "agents", "billing.md"),
						`---\n${stringify({ ...billingDefinition, tools: [tools[0]] })}---\n\nAnswer.\n`,
					)
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{ file: "./agents/billing.md", action: "update", fields: ["tools"] },
					])
					billing.paths["/invoices/{id}"].get.operationId = "getInvoice"
					yield* fs.writeFileString(
						path.join(root, "agents", "billing.md"),
						`---\n${stringify(billingDefinition)}---\n\nAnswer.\n`,
					)
					const listed = yield* cli.run(["agents", "list"])
					expect(listed.exitCode, listed.stderr).toBe(0)
					const {
						data: [saved],
					} = JSON.parse(listed.stdout) as { data: ReadonlyArray<JsonAgent> }
					if (saved === undefined) {
						throw new Error("The imported Agent is missing.")
					}
					const exported = yield* fs.makeTempDirectoryScoped()
					const project = yield* Effect.promise(() =>
						agentProjectFiles(saved, "http://localhost:1337"),
					)
					for (const [file, text] of Object.entries(project.files)) {
						const dest = path.join(exported, file)
						yield* fs.makeDirectory(path.dirname(dest), { recursive: true })
						yield* fs.writeFileString(dest, text)
					}
					const applyExport = (...flags: Array<string>) =>
						cli.run(
							[
								"apply",
								"--lock-file",
								path.join(exported, "checkfu-lock.json"),
								...flags,
								exported,
							],
							{
								fileSystem: NodeFileSystem.layer,
							},
						)
					expect(plan(yield* applyExport("--dry-run"))).toMatchObject([
						{ action: "unchanged", id: saved.id },
					])
					const exportedFile = path.join(exported, project.definitionFile)
					const markdown = yield* fs.readFileString(exportedFile)
					yield* fs.writeFileString(
						exportedFile,
						markdown.replace("name: Billing", "name: Accounts"),
					)
					expect(plan(yield* applyExport("--dry-run"))).toMatchObject([
						{ action: "update", id: saved.id, fields: ["name"] },
					])
					expect(plan(yield* applyExport("--yes"))).toMatchObject([
						{ action: "update", id: saved.id },
					])
					expect(plan(yield* applyExport("--dry-run"))).toMatchObject([
						{ action: "unchanged", id: saved.id },
					])
					const renamed = yield* cli.run(["agents", "retrieve", "--agent-id", saved.id])
					expect(renamed.exitCode, renamed.stderr).toBe(0)
					expect(JSON.parse(renamed.stdout)).toMatchObject({
						id: saved.id,
						name: "Accounts",
						version: saved.version + 1,
						replies_only: true,
						tools: saved.tools,
					})

					const edit = Promise.withResolvers<Response>()
					const read = yield* cli.run(["agents", "retrieve", "--agent-id", saved.id], {
						interceptFetch: async (next, request) => {
							const headers = new Headers(request.headers)
							headers.set("content-type", "application/json")
							const edited = await next(
								new Request(request.url, {
									method: "POST",
									headers,
									body: JSON.stringify({
										version: saved.version + 1,
										tools: saved.tools.map((tool) =>
											tool.type === "openapi_toolset" && tool.name === "inline"
												? { ...tool, base_url: "https://billing.example.com/moved" }
												: tool,
										),
									}),
								}),
							)
							edit.resolve(edited)
							return next(request)
						},
					})
					expect(read.exitCode, read.stderr).toBe(0)
					const edited = yield* Effect.promise(() => edit.promise)
					expect(edited.status, yield* Effect.promise(() => edited.text())).toBe(200)
					yield* fs.writeFileString(
						exportedFile,
						markdown.replace("name: Billing", "name: Reports"),
					)
					expect(plan(yield* applyExport("--dry-run"))).toMatchObject([
						{ action: "blocked", id: saved.id, fields: ["tools", "name"] },
					])
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{ file: "./agents/billing.md", action: "blocked", fields: ["tools", "name"] },
					])
				}),
			).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
		)
	})

	it.each([
		[
			"with",
			{
				type: "object",
				properties: { path: { type: "object", properties: { id: { type: "string" } } } },
			},
		],
		["without", undefined],
	] as const)(
		"settles an agent whose OpenAPI operations are given directly, %s an input_schema",
		async (_label, input_schema) => {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const cli = yield* makeProjectTestServer()
						const fs = yield* FileSystem.FileSystem
						const path = yield* Path.Path
						const root = yield* fs.makeTempDirectoryScoped()
						const lock = path.join(root, "checkfu-lock.json")
						yield* fs.makeDirectory(path.join(root, "agents"))
						const tools = [
							{
								type: "openapi_toolset",
								name: "billing",
								base_url: "https://billing.example.com/v1",
								operations: [
									{
										name: "getInvoice",
										description: "Read one invoice",
										method: "get",
										path: "/invoices/{id}",
										parameters: [
											{ name: "id", in: "path", required: true, style: "simple", explode: false },
										],
										...(input_schema === undefined ? {} : { input_schema }),
									},
								] as const,
							},
						] as const
						yield* fs.writeFileString(
							path.join(root, "agents", "billing.md"),
							`---\n${stringify({ name: "Billing", model: "fixture-model", tools })}---\n\nAnswer.\n`,
						)
						const fileSystem = NodeFileSystem.layer
						expect(
							plan(yield* cli.run(["apply", "--lock-file", lock, "--yes", root], { fileSystem })),
						).toMatchObject([{ file: "./agents/billing.md", action: "create" }])
						const writes: Array<string> = []
						const again = yield* cli.run(["apply", "--lock-file", lock, "--yes", root], {
							fileSystem,
							interceptFetch: (next, request) => {
								if (request.method !== "GET") {
									writes.push(`${request.method} ${new URL(request.url).pathname}`)
								}
								return next(request)
							},
						})
						expect(plan(again)).toMatchObject([
							{ file: "./agents/billing.md", action: "unchanged" },
						])
						expect(writes).toEqual([])
						if (input_schema !== undefined) {
							const [tool] = tools
							const [operation] = tool.operations
							const updated = {
								...tool,
								operations: [
									{
										...operation,
										input_schema: {
											type: "object",
											properties: {
												path: { type: "object", properties: { id: { type: "integer" } } },
											},
										},
									},
								],
							}
							yield* fs.writeFileString(
								path.join(root, "agents", "billing.md"),
								`---\n${stringify({ name: "Billing", model: "fixture-model", tools: [updated] })}---\n\nAnswer.\n`,
							)
							const apply = () =>
								cli.run(["apply", "--lock-file", lock, "--yes", root], { fileSystem })
							expect(plan(yield* apply())).toMatchObject([
								{ file: "./agents/billing.md", action: "update", fields: ["tools"] },
							])
							expect(plan(yield* apply())).toMatchObject([
								{ file: "./agents/billing.md", action: "unchanged" },
							])
						}
					}),
				).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			)
		},
	)

	it("refuses duplicate owners in a project lock before reading or changing a resource", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lock = path.join(root, "checkfu-lock.json")
					const active = "./agents/live.md"
					const missing = "./agents/removed.md"
					yield* fs.makeDirectory(path.join(root, "agents"))
					yield* fs.writeFileString(
						path.join(root, active),
						"---\nname: Maintained\nmodel: fixture-model\n---\n\nAnswer clearly.\n",
					)
					const apply = ["apply", "--lock-file", lock]
					const created = plan(
						yield* cli.run([...apply, "--yes", root], { fileSystem: NodeFileSystem.layer }),
					)
					expect(created).toMatchObject([{ file: active, action: "create" }])
					const settled = yield* Schema.decodeEffect(ProjectLockfile)(
						yield* fs.readFileString(lock),
					)
					const entry = settled.resources[active]
					if (entry === undefined) {
						throw new Error("The project did not record the agent")
					}
					const contents = formatProjectLockfile({
						...settled,
						resources: { ...settled.resources, [missing]: entry },
					})
					yield* fs.writeFileString(lock, contents)
					const requests: Array<string> = []
					for (const flags of [[], ["--dry-run"], ["--yes", "--prune", "--force"]]) {
						const result = yield* cli.run([...apply, ...flags, root], {
							fileSystem: NodeFileSystem.layer,
							interceptFetch: (next, request) => {
								requests.push(new URL(request.url).pathname)
								return next(request)
							},
						})
						expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
						expect(result.stderr).toContain(
							`agent ${entry.id} is owned by both ${active} and ${missing}.`,
						)
						expect(yield* fs.readFileString(lock)).toBe(contents)
					}
					expect(requests).toEqual([])
					expect(
						yield* fs.readDirectory(path.join(path.dirname(lock), ".checkfu-apply-locks")),
					).toEqual([])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("round-trips an exported automation without moving its historical pin", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const agent = yield* cli.run([
						"agents",
						"create",
						"--name",
						"Reporter",
						"--model",
						"fixture-model",
					])
					expect(agent.exitCode).toBe(0)
					const { id: agentId } = JSON.parse(agent.stdout) as { id: string }
					const environment = yield* cli.run(["environments", "create", "--name", "Cloud"])
					expect(environment.exitCode).toBe(0)
					const { id: environmentId } = JSON.parse(environment.stdout) as { id: string }
					const vault = yield* cli.run(["vaults", "create", "--display-name", "Reports"])
					expect(vault.exitCode).toBe(0)
					const { id: vaultId } = JSON.parse(vault.stdout) as { id: string }
					const token = "fixture-report-machine-token"
					const credential = yield* cli.run(
						["vaults:credentials", "create", "--vault-id", vaultId],
						{
							stdin: JSON.stringify({
								auth: {
									type: "static_secret",
									scope: { match: "prefix", targets: ["https://reports.example.com/api/"] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token,
								},
							}),
						},
					)
					expect(credential.exitCode).toBe(0)
					const { id: credentialId } = JSON.parse(credential.stdout) as { id: string }
					const text = '  Report: "Open, please."\nKeep both lines.  \n'
					const created = yield* cli.run(["automations", "create"], {
						stdin: JSON.stringify({
							name: "Morning report",
							agent: agentId,
							environment_id: environmentId,
							vault_ids: [vaultId],
							machine_credentials: [{ credential_id: credentialId, env: "REPORT_TOKEN" }],
							initial_events: [{ type: "user.message", content: [{ type: "text", text }] }],
							schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
						}),
					})
					expect(created.exitCode).toBe(0)
					const snapshot = JSON.parse(created.stdout) as JsonAutomation
					const changed = yield* cli.run([
						"agents",
						"update",
						"--agent-id",
						agentId,
						"--current-version",
						"1",
						"--name",
						"Current reporter",
					])
					expect(changed.exitCode).toBe(0)
					expect(JSON.parse(changed.stdout)).toMatchObject({ version: 2 })
					const baseUrl = "http://localhost:1337"
					const other = yield* Effect.promise(() =>
						automationProjectFiles({ ...snapshot, id: "auto_fixture_second" }, baseUrl),
					)
					const project = yield* Effect.promise(() =>
						automationProjectFiles(snapshot, baseUrl + "/"),
					)
					expect(other.definitionFile).not.toBe(project.definitionFile)
					const definition = project.files[project.definitionFile] ?? ""
					expect(definition).toContain("version: 1")
					expect(definition).toContain(`id: ${agentId}`)
					expect(definition).toContain(`credential_id: ${credentialId}`)
					expect(definition).toContain("env: REPORT_TOKEN")
					expect(definition).not.toContain(token)
					yield* fs.makeDirectory(path.join(root, "automations"))
					for (const [file, content] of Object.entries(project.files)) {
						yield* fs.writeFileString(path.join(root, file), content)
					}
					const requests: Array<string> = []
					const options = {
						fileSystem: NodeFileSystem.layer,
						interceptFetch: (next: (request: Request) => Promise<Response>, request: Request) => {
							requests.push(`${request.method} ${new URL(request.url).pathname}`)
							return next(request)
						},
					}
					const apply = ["apply", "--lock-file", path.join(root, "checkfu-lock.json")]
					expect(plan(yield* cli.run([...apply, "--dry-run", root], options))).toMatchObject([
						{ file: `./${project.definitionFile}`, id: snapshot.id, action: "unchanged" },
					])
					expect(requests).toEqual([
						"GET /v1/auth/verify",
						`GET /v1/automations/${snapshot.id}`,
						`GET /v1/automations/${snapshot.id}`,
					])

					const file = path.join(root, project.definitionFile)
					yield* fs.writeFileString(
						file,
						definition
							.replace("Morning report", "Updated report")
							.replace("REPORT_TOKEN", "REPORT_API_TOKEN"),
					)
					expect(plan(yield* cli.run([...apply, "--yes", file], options))).toMatchObject([
						{ file: `./${project.definitionFile}`, id: snapshot.id, action: "update" },
					])
					const retrieved = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						snapshot.id,
					])
					expect(retrieved.exitCode).toBe(0)
					expect(JSON.parse(retrieved.stdout)).toMatchObject({
						name: "Updated report",
						agent: { id: agentId, version: 1 },
						initial_events: snapshot.initial_events,
						vault_ids: [vaultId],
						machine_credentials: [{ credential_id: credentialId, env: "REPORT_API_TOKEN" }],
					})

					const updated = parseProjectDocument(yield* fs.readFileString(file), "mapping")
					yield* fs.writeFileString(
						file,
						stringify({ type: "automation", ...updated.body, machine_credentials: [] }),
					)
					expect(plan(yield* cli.run([...apply, "--yes", file], options))).toMatchObject([
						{ file: `./${project.definitionFile}`, id: snapshot.id, action: "update" },
					])
					const cleared = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						snapshot.id,
					])
					expect(cleared.exitCode).toBe(0)
					expect(JSON.parse(cleared.stdout)).toMatchObject({ machine_credentials: [] })
					expect(plan(yield* cli.run([...apply, "--dry-run", file], options))).toMatchObject([
						{ file: `./${project.definitionFile}`, id: snapshot.id, action: "unchanged" },
					])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("preserves Environment networking when a project leaves it unspecified", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const file = path.join(root, "cloud.yaml")
					const lock = path.join(root, "checkfu-lock.json")
					const apply = (...flags: Array<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, file], {
							fileSystem: NodeFileSystem.layer,
						})
					const write = (name: string, config?: Schema.JsonObject) =>
						fs.writeFileString(file, stringify({ type: "environment", name, config }))
					const networking = {
						type: "limited",
						allowed_hosts: ["docs.example.test"],
						allow_mcp_servers: false,
						allow_package_managers: false,
					}
					const limited = { type: "cloud", networking }
					const setup = { script: "printf ready" }
					yield* write("Cloud", limited)
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "create" }])
					const listed = yield* cli.run(["environments", "list"])
					expect(listed.exitCode, listed.stderr).toBe(0)
					const { data } = JSON.parse(listed.stdout) as { data: ReadonlyArray<JsonEnvironment> }
					const environment = data[0]
					if (environment === undefined) {
						throw new Error("The applied Environment is missing.")
					}
					const read = () =>
						Effect.gen(function* () {
							const result = yield* cli.run([
								"environments",
								"retrieve",
								"--environment-id",
								environment.id,
							])
							expect(result.exitCode, result.stderr).toBe(0)
							return JSON.parse(result.stdout) as JsonEnvironment
						})

					yield* write("Cloud", { type: "cloud", setup })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{
							action: "update",
							fields: ["config"],
							changes: { config: { to: { ...limited, setup } } },
						},
					])
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect((yield* read()).config).toEqual({ ...limited, setup })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])

					yield* write("Renamed Cloud")
					expect(plan(yield* apply("--yes"))).toMatchObject([
						{ action: "update", fields: ["name"] },
					])
					expect((yield* read()).config).toEqual({ ...limited, setup })

					const edited = { ...networking, allowed_hosts: ["app.example.test"] }
					const update = yield* cli.run(
						["environments", "update", "--environment-id", environment.id],
						{ stdin: JSON.stringify({ config: { type: "cloud", networking: edited, setup } }) },
					)
					expect(update.exitCode, update.stderr).toBe(0)
					yield* write("Cloud", { type: "cloud", setup })
					expect((yield* apply("--yes")).stderr).toContain(
						"This file differs from it in name. It does not set config.networking, so config settings it leaves out are not listed and keep their remote values, even with --force.",
					)
					expect(plan(yield* apply("--yes", "--force"))).toMatchObject([
						{ action: "update", fields: ["name"] },
					])
					expect((yield* read()).config).toEqual({ type: "cloud", networking: edited, setup })

					const replacement = { type: "cloud", networking: { type: "unrestricted" } }
					yield* write("Renamed Cloud", replacement)
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect((yield* read()).config).toEqual(replacement)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("applies Environment browser changes when networking is unspecified and clears browser on replacement", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const file = path.join(root, "cloud.yaml")
					const lock = path.join(root, "checkfu-lock.json")
					const apply = (...flags: Array<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, file], {
							fileSystem: NodeFileSystem.layer,
						})
					const write = (name: string, config?: Schema.JsonObject) =>
						fs.writeFileString(file, stringify({ type: "environment", name, config }))
					const unrestricted = { type: "cloud", networking: { type: "unrestricted" } }
					const browser = { type: "cloud" }
					const setup = { script: "printf ready" }
					const limited = {
						type: "cloud",
						networking: {
							type: "limited",
							allowed_hosts: ["docs.example.test"],
							allow_mcp_servers: false,
							allow_package_managers: false,
						},
					}

					yield* write("Cloud", unrestricted)
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "create" }])
					const listed = yield* cli.run(["environments", "list"])
					expect(listed.exitCode, listed.stderr).toBe(0)
					const { data } = JSON.parse(listed.stdout) as { data: ReadonlyArray<JsonEnvironment> }
					const environment = data[0]
					if (environment === undefined) {
						throw new Error("The applied Environment is missing.")
					}
					const read = () =>
						Effect.gen(function* () {
							const result = yield* cli.run([
								"environments",
								"retrieve",
								"--environment-id",
								environment.id,
							])
							expect(result.exitCode, result.stderr).toBe(0)
							return JSON.parse(result.stdout) as JsonEnvironment
						})
					expect((yield* read()).config).toEqual(unrestricted)

					yield* write("Cloud", { type: "cloud", browser })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{
							action: "update",
							fields: ["config"],
							changes: { config: { to: { ...unrestricted, browser } } },
						},
					])
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect((yield* read()).config).toEqual({ ...unrestricted, browser })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])

					yield* write("Cloud", { type: "cloud", setup })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{
							action: "update",
							fields: ["config"],
							changes: { config: { to: { ...unrestricted, browser, setup } } },
						},
					])
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect((yield* read()).config).toEqual({ ...unrestricted, browser, setup })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])

					yield* write("Cloud", limited)
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{
							action: "update",
							fields: ["config"],
							changes: { config: { to: limited } },
						},
					])
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect((yield* read()).config).toEqual(limited)
					expect((yield* read()).config.browser).toBeUndefined()
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])

					yield* write("Cloud", { type: "cloud", browser })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{
							action: "update",
							fields: ["config"],
							changes: { config: { to: { ...limited, browser } } },
						},
					])
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect((yield* read()).config).toEqual({ ...limited, browser })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("applies changed variables, files and services of an Environment whose file leaves networking out", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const file = path.join(root, "cloud.yaml")
					const lock = path.join(root, "checkfu-lock.json")
					const apply = (...flags: Array<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, file], {
							fileSystem: NodeFileSystem.layer,
						})
					const expected = { type: "cloud", networking: { type: "unrestricted" } }
					yield* fs.writeFileString(
						file,
						stringify({ type: "environment", name: "Cloud", config: { type: "cloud" } }),
					)
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "create" }])

					const service = {
						name: "web",
						command: "python3 -m http.server 8032",
						ready: { tcp_port: 8032, timeout_seconds: 10 },
						restart: "on_failure",
					}
					for (const [field, value] of Object.entries({
						env: { NODE_ENV: "production" },
						files: [{ path: "/home/agent/.npmrc", content: "fund=false\n" }],
						services: [service],
					})) {
						Object.assign(expected, { [field]: value })
						yield* fs.writeFileString(
							file,
							stringify({
								type: "environment",
								name: "Cloud",
								config: { type: "cloud", [field]: value },
							}),
						)
						expect(plan(yield* apply("--dry-run"))).toMatchObject([
							{ action: "update", fields: ["config"], changes: { config: { to: expected } } },
						])
						expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
						const listed = yield* cli.run(["environments", "list"])
						expect(listed.exitCode, listed.stderr).toBe(0)
						expect(JSON.parse(listed.stdout)).toMatchObject({ data: [{ config: expected }] })
						expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])
					}
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("applies a service without a readiness timeout and restart once, and then finds no change", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const file = path.join(root, "cloud.yaml")
					const lock = path.join(root, "checkfu-lock.json")
					const apply = (...flags: Array<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, file], {
							fileSystem: NodeFileSystem.layer,
						})
					const write = (services?: ReadonlyArray<Schema.JsonObject>) =>
						fs.writeFileString(
							file,
							stringify({
								type: "environment",
								name: "Cloud",
								config: { type: "cloud", ...(services === undefined ? {} : { services }) },
							}),
						)
					yield* write()
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "create" }])
					yield* write([{ name: "web", command: "serve", ready: { tcp_port: 8032 } }])
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect(plan(yield* apply("--dry-run"))).toMatchObject([{ action: "unchanged" }])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("names the settings an Environment file leaves out, and blocks a change the API refuses", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const file = path.join(root, "cloud.yaml")
					const lock = path.join(root, "checkfu-lock.json")
					const apply = (...flags: Array<string>) =>
						cli.run(["apply", "--lock-file", lock, ...flags, file], {
							fileSystem: NodeFileSystem.layer,
						})
					const write = (name: string, config?: Schema.JsonObject) =>
						fs.writeFileString(file, stringify({ type: "environment", name, config }))
					const limited = {
						type: "limited",
						allowed_hosts: ["api.example.test"],
						allow_mcp_servers: false,
						allow_package_managers: false,
					}
					const packages = { apt: ["ripgrep"] }

					yield* write("Cloud", { type: "cloud", networking: limited, packages })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{ action: "blocked", reason: expect.stringContaining("cannot reach deb.debian.org") },
					])
					yield* write("Cloud", {
						type: "cloud",
						networking: limited,
						env: { NODE_ENV: "production" },
						setup: { script: "true" },
					})
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "create" }])
					expect(plan(yield* apply("--dry-run"))[0]).not.toHaveProperty("reason")

					const kept =
						"The file leaves out config.networking, config.env, config.setup, so the saved values stay. Set config.networking to replace the whole config."
					yield* write("Cloud")
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{ action: "unchanged", reason: kept },
					])
					yield* write("Renamed")
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update", reason: kept }])

					yield* write("Renamed", { type: "cloud", packages })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{ action: "blocked", reason: expect.stringContaining("cannot reach deb.debian.org") },
					])
					yield* write("Renamed", { type: "self_hosted" })
					expect(plan(yield* apply("--dry-run"))).toMatchObject([
						{
							action: "blocked",
							reason: expect.stringContaining("config.type can only be set when"),
						},
					])
					const refused = yield* apply("--yes")
					expect(refused.exitCode).toBe(2)
					expect(refused.stderr).toContain("config.type can only be set when")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("qualifies a saved Environment definition with its exact network policy and deployment binding", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const baseUrl = "http://localhost:1337"
					const limited = {
						type: "limited",
						allowed_hosts: ["tools.example.test", "api.example.test"],
						allow_mcp_servers: true,
						allow_package_managers: false,
					} as const
					const policies = [
						limited,
						{ ...limited, allowed_hosts: [], allow_mcp_servers: false },
						{ type: "unrestricted" },
					] as const
					for (const networking of policies) {
						const created = yield* cli.run(["environments", "create"], {
							stdin: JSON.stringify({
								name: "Cloud",
								config: { type: "cloud", networking },
							}),
						})
						expect(created.exitCode, created.stderr).toBe(0)
						const saved = JSON.parse(created.stdout) as JsonEnvironment
						expect(saved.config.networking).toEqual(networking)
						const body = { name: saved.name, description: saved.description, config: saved.config }
						const definition = { kind: "environment", body }
						const file = `environments/cloud--${saved.id}.yaml`
						const encoded = stringify({ type: definition.kind, ...body }, { lineWidth: 0 })
						expect(parseProjectDocument(encoded, "mapping").body).toEqual(body)
						const root = yield* fs.makeTempDirectoryScoped()
						yield* fs.makeDirectory(path.join(root, "environments"))
						yield* fs.writeFileString(path.join(root, file), encoded)
						const lock = path.join(root, "checkfu-lock.json")
						yield* fs.writeFileString(
							lock,
							formatProjectLockfile({
								version: 1,
								base_url: baseUrl,
								resources: {
									[`./${file}`]: {
										kind: "environment",
										id: saved.id,
										hash: fingerprint(definition),
									},
								},
							}),
						)
						const requests: Array<string> = []
						const options = {
							fileSystem: NodeFileSystem.layer,
							interceptFetch: (next: (request: Request) => Promise<Response>, request: Request) => {
								requests.push(`${request.method} ${new URL(request.url).pathname}`)
								return next(request)
							},
						}
						const apply = ["apply", "--lock-file", lock, "--dry-run", root]
						expect(plan(yield* cli.run(apply, options))).toMatchObject([
							{ file: `./${file}`, id: saved.id, action: "unchanged" },
						])
						expect(requests).toEqual([
							"GET /v1/auth/verify",
							`GET /v1/environments/${saved.id}`,
							`GET /v1/environments/${saved.id}`,
						])
						if (networking === limited) {
							const changed = yield* cli.run(
								["environments", "update", "--environment-id", saved.id],
								{
									stdin: JSON.stringify({
										version: saved.version,
										config: {
											type: "cloud",
											networking: { ...limited, allow_package_managers: true },
										},
									}),
								},
							)
							expect(changed.exitCode, changed.stderr).toBe(0)
							requests.length = 0
							expect(plan(yield* cli.run(apply, options))).toMatchObject([
								{
									file: `./${file}`,
									id: saved.id,
									action: "blocked",
									reason: expect.stringContaining(
										"Update the file to match the remote configuration",
									),
								},
							])
							expect(requests).toEqual([
								"GET /v1/auth/verify",
								`GET /v1/environments/${saved.id}`,
								`GET /v1/environments/${saved.id}`,
							])
							requests.length = 0
							const foreign = yield* cli.run(
								["--base-url", "https://alternate.example.test", ...apply],
								options,
							)
							expect(foreign.exitCode).toBe(USAGE_EXIT_CODE)
							expect(foreign.stderr).toContain(
								`belongs to ${baseUrl}, and this command uses https://alternate.example.test. To apply there, add --base-url ${baseUrl}.`,
							)
							expect(requests).toEqual([])

							const remote = JSON.parse(changed.stdout) as JsonEnvironment
							const adopted = { ...body, config: remote.config }
							yield* fs.writeFileString(
								path.join(root, file),
								stringify({ type: "environment", ...adopted }, { lineWidth: 0 }),
							)
							const reconciled = yield* cli.run(
								["apply", "--lock-file", lock, "--yes", root],
								options,
							)
							expect(plan(reconciled)).toMatchObject([
								{ file: `./${file}`, id: saved.id, action: "unchanged" },
							])
							expect(requests).toEqual([
								"GET /v1/auth/verify",
								`GET /v1/environments/${saved.id}`,
								`GET /v1/environments/${saved.id}`,
							])
							const adoptedLock = yield* Schema.decodeEffect(ProjectLockfile)(
								yield* fs.readFileString(lock),
							)
							expect(adoptedLock.resources[`./${file}`]?.hash).toBe(
								fingerprint({ kind: "environment", body: adopted }),
							)
						}
					}
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("confirms explicit automation session defaults and applies intentional resets", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lockFile = path.join(root, "checkfu-lock.json")
					const agentFile = path.join(root, "agents", "support.md")
					const envFile = path.join(root, "environments", "cloud.yaml")
					const automationFile = path.join(root, "automations", "report.md")
					for (const file of [agentFile, envFile, automationFile]) {
						yield* fs.makeDirectory(path.dirname(file))
					}
					yield* fs.writeFileString(
						agentFile,
						"---\nname: Support\nmodel: fixture-model\n---\n\nAnswer directly.\n",
					)
					yield* fs.writeFileString(envFile, "name: Cloud\n")
					const header = [
						"---",
						"name: Report",
						"agent: {path: ../agents/support.md}",
						"environment_id: ../environments/cloud.yaml",
						"schedule: {type: cron, expression: '0 9 * * 1-5', timezone: UTC}",
					]
					const write = (...extra: Array<string>) =>
						fs.writeFileString(
							automationFile,
							[...header, ...extra, "---", "", "Write the report.", ""].join("\n"),
						)
					const fileSystem = NodeFileSystem.layer
					const apply = (...args: Array<string>) =>
						cli.run(["apply", "--lock-file", lockFile, ...args], { fileSystem })
					const retrieve = (id: string) =>
						Effect.map(
							cli.run(["automations", "retrieve", "--automation-id", id]),
							(result) => JSON.parse(result.stdout) as JsonAutomation,
						)

					const explicitDefaults = [
						"resources: []",
						"vault_ids: []",
						"mcp_server_credentials: []",
						"custom_tools: refuse",
						"approvals: refuse",
					]
					yield* write(...explicitDefaults)
					const created = plan(yield* apply("--yes", root))
					const automationId = created.at(-1)?.id ?? ""
					expect(created.at(-1)).toMatchObject({ action: "create", id: automationId })
					expect(yield* retrieve(automationId)).toMatchObject({
						custom_tools: "refuse",
						approvals: "refuse",
						resources: [],
						vault_ids: [],
						mcp_server_credentials: [],
					})
					const stable = { action: "unchanged", id: automationId }
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject(stable)
					yield* write()
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject(stable)
					yield* write("custom_tools: wait")
					expect(plan(yield* apply("--yes", automationFile)).at(-1)).toMatchObject({
						action: "update",
						fields: ["custom_tools"],
						id: automationId,
					})
					expect(yield* retrieve(automationId)).toMatchObject({
						custom_tools: "wait",
						resources: [],
						vault_ids: [],
					})
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject({
						action: "unchanged",
					})

					yield* write(...explicitDefaults)
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject({
						changes: { custom_tools: { from: "wait", to: "refuse" } },
					})
					expect(plan(yield* apply("--yes", automationFile)).at(-1)).toMatchObject({
						action: "update",
						fields: ["custom_tools"],
					})
					expect(yield* retrieve(automationId)).toMatchObject({ custom_tools: "refuse" })
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject({
						action: "unchanged",
					})

					yield* write(...explicitDefaults.slice(0, -1), "approvals: wait")
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject({
						action: "update",
						changes: { approvals: { from: "refuse", to: "wait" } },
					})
					expect(yield* retrieve(automationId)).toMatchObject({
						custom_tools: "refuse",
						approvals: "refuse",
					})
					expect(plan(yield* apply("--yes", automationFile)).at(-1)).toMatchObject({
						action: "update",
						id: automationId,
						fields: ["approvals"],
					})
					expect(yield* retrieve(automationId)).toMatchObject({
						custom_tools: "refuse",
						approvals: "wait",
					})
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject(stable)
					yield* write(...explicitDefaults)
					expect(plan(yield* apply("--yes", automationFile)).at(-1)).toMatchObject({
						action: "update",
						id: automationId,
						fields: ["approvals"],
					})
					expect(yield* retrieve(automationId)).toMatchObject({ approvals: "refuse" })
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("validates locally, creates dependencies first, and reconciles the same resource IDs", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lockFile = path.join(root, "checkfu-lock.json")
					const agentFile = path.join(root, "agents", "support.md")
					const envFile = path.join(root, "environments", "cloud.yaml")
					const automationFile = path.join(root, "automations", "report.md")
					for (const file of [agentFile, envFile, automationFile]) {
						yield* fs.makeDirectory(path.dirname(file))
					}
					const agent = (prompt: string) =>
						`---\nname: Support\nmodel: fixture-model\n---\n\n${prompt}\n`
					yield* fs.writeFileString(agentFile, agent("Answer directly."))
					yield* fs.writeFileString(envFile, "name: Cloud\n")
					const automationHeader = [
						"---",
						"name: Report",
						"agent: {path: ../agents/support.md}",
						"environment_id: ../environments/cloud.yaml",
						"schedule: {type: cron, expression: '0 9 * * 1-5', timezone: UTC}",
					].join("\n")
					yield* fs.writeFileString(
						automationFile,
						[
							automationHeader,
							"initial_events:",
							"  - type: user.message",
							"    content:",
							"      - {type: text, text: Write the report.}",
							"      - {type: text, text: Cite the source.}",
							"---",
						].join("\n"),
					)
					const fileSystem = NodeFileSystem.layer
					const apply = (...args: Array<string>) =>
						cli.run(["apply", "--lock-file", lockFile, ...args], { fileSystem })

					const info = yield* cli.run(["agent", "info", agentFile], { fileSystem, env: {} })
					expect(info.exitCode).toBe(0)
					expect(JSON.parse(info.stdout)).toEqual({
						name: "Support",
						model: "fixture-model",
						system: "Answer directly.",
					})

					yield* fs.writeFileString(
						agentFile,
						"---\nname: Invalid harness\nmodel: fixture-model\nharness: unknown\n---\n",
					)
					const invalid = yield* apply("--yes", automationFile)
					expect(invalid.exitCode).toBe(USAGE_EXIT_CODE)
					expect(invalid.stderr).toContain("./agents/support.md")
					expect(invalid.stderr).toContain("harness")
					expect(yield* fs.exists(lockFile)).toBe(false)
					yield* fs.writeFileString(agentFile, agent("Answer directly."))

					const preview = plan(yield* apply("--dry-run", root))
					expect(preview).toMatchObject([
						{ file: "./agents/support.md", action: "create" },
						{ file: "./environments/cloud.yaml", action: "create" },
						{ file: "./automations/report.md", action: "create" },
					])
					expect(yield* fs.exists(lockFile)).toBe(false)
					const needsConfirmation = yield* apply(automationFile)
					expect(needsConfirmation.stderr).toContain("--yes")
					expect(yield* fs.exists(lockFile)).toBe(false)

					expect(
						plan(yield* apply("--yes", automationFile)).map(({ file, action }) => ({
							file,
							action,
						})),
					).toMatchObject(preview.map(({ file, action }) => ({ file, action })))
					yield* fs.writeFileString(envFile, "name: Cloud\nconfig: {type: cloud}\n")
					const unchanged = plan(yield* apply())
					expect(unchanged.map(({ action }) => action)).toEqual([
						"unchanged",
						"unchanged",
						"unchanged",
					])
					const agentId = unchanged[0]?.id ?? ""
					const environmentId = unchanged[1]?.id ?? ""
					yield* fs.writeFileString(
						envFile,
						"name: Cloud\nconfig: {type: cloud}\nmetadata: {site: west, unused: ''}\n",
					)
					expect(plan(yield* apply("--yes", envFile))[0]).toMatchObject({
						action: "update",
						id: environmentId,
					})
					const getEnvironment = () =>
						cli.run(["environments", "retrieve", "--environment-id", environmentId])
					const updatedEnvironment = JSON.parse((yield* getEnvironment()).stdout)
					expect(updatedEnvironment.version).toBe(2)
					expect(updatedEnvironment.metadata).toEqual({ site: "west" })
					yield* fs.writeFileString(envFile, "name: Cloud\nconfig: {type: cloud}\n")
					expect(plan(yield* apply("--yes", envFile))[0]).toMatchObject({
						action: "update",
						id: environmentId,
					})
					expect(JSON.parse((yield* getEnvironment()).stdout).metadata).toEqual({})
					const automationId = unchanged[2]?.id ?? ""
					const priorLock = yield* fs.readFileString(lockFile)
					const priorSource = yield* fs.readFileString(automationFile)
					yield* fs.writeFileString(
						automationFile,
						priorSource.replace(/^---\n/u, "---\ntype: automation\n"),
					)
					expect(plan(yield* apply("--yes", automationFile))).toEqual(unchanged)
					expect(yield* fs.readFileString(lockFile)).toBe(priorLock)
					const automation = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						automationId,
					])
					expect(JSON.parse(automation.stdout)).toMatchObject({
						id: automationId,
						type: "automation",
						agent: { id: agentId, version: 1 },
						environment_id: environmentId,
						initial_events: [{ content: [{ text: "Write the report.\nCite the source." }] }],
					})

					yield* fs.writeFileString(
						automationFile,
						`${automationHeader}\n---\n\nWrite the report.\nCite the source.\n`,
					)
					expect(plan(yield* apply("--dry-run", automationFile)).at(-1)).toMatchObject({
						action: "unchanged",
					})

					yield* fs.writeFileString(agentFile, agent("Explain your answer."))
					const updatePreview = plan(yield* apply("--dry-run", automationFile))
					expect(updatePreview[0]).toMatchObject({
						changes: { system: { from: "Answer directly.", to: "Explain your answer." } },
					})
					expect(updatePreview.at(-1)).toMatchObject({
						changes: { agent: { to: { type: "agent", id: agentId, version: 2 } } },
					})
					let automationUpdate: unknown
					const updatedTogether = plan(
						yield* cli.run(["apply", "--lock-file", lockFile, "--yes", automationFile], {
							fileSystem,
							interceptFetch: async (next, request) => {
								if (
									request.method === "POST" &&
									new URL(request.url).pathname === `/v1/automations/${automationId}`
								) {
									automationUpdate = await request.clone().json()
								}
								return next(request)
							},
						}),
					)
					expect(updatedTogether[0]).toEqual({
						file: "./agents/support.md",
						action: "update",
						id: agentId,
						fields: ["system"],
					})
					expect(updatedTogether.at(-1)).toMatchObject({
						file: "./automations/report.md",
						action: "update",
						fields: ["agent"],
					})
					expect(automationUpdate).toEqual({
						agent: { type: "agent", id: agentId, version: 2 },
						revision: 1,
					})
					const repinned = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						automationId,
					])
					expect(JSON.parse(repinned.stdout)).toMatchObject({ agent: { id: agentId, version: 2 } })

					const outOfBand = yield* cli.run([
						"agents",
						"update",
						"--agent-id",
						agentId,
						"--current-version",
						"2",
						"--name",
						"Remote edits",
					])
					expect(outOfBand.exitCode).toBe(0)
					expect(plan(yield* apply("--dry-run", agentFile))[0]).toMatchObject({
						action: "blocked",
						id: agentId,
						changes: { name: { from: "Remote edits", to: "Support" } },
					})
					expect(plan(yield* apply("--yes", "--force", agentFile))[0]).toMatchObject({
						action: "update",
						id: agentId,
					})

					yield* fs.remove(automationFile)
					expect(plan(yield* apply("--yes", "--prune")).at(-1)).toEqual({
						file: "./automations/report.md",
						action: "archive",
						id: automationId,
					})
					const archived = yield* cli.run([
						"automations",
						"retrieve",
						"--automation-id",
						automationId,
					])
					expect(JSON.parse(archived.stdout)).toMatchObject({ status: "archived" })
					expect(
						yield* fs.readDirectory(path.join(path.dirname(lockFile), ".checkfu-apply-locks")),
					).toEqual([])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("applies a dashboard export to the same agent ID", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const metadata = { team: "reports", queue: "nightly" }
					const mcpServers = [{ type: "url", name: "reports", url: "https://reports.example/mcp" }]
					const tools = [
						{
							type: "mcp_toolset",
							mcp_server_name: "reports",
							default_config: { enabled: false },
							configs: [{ name: "summary", enabled: true }],
						},
					]
					const made = yield* cli.run([
						"agents",
						"create",
						"--name",
						"Exported agent",
						"--model",
						"fixture-model",
						"--system",
						"Write the report.\nCite sources.",
						"--metadata",
						JSON.stringify(metadata),
						"--mcp-servers",
						JSON.stringify(mcpServers),
						"--tools",
						JSON.stringify(tools),
					])
					expect(made.exitCode).toBe(0)
					const agent = JSON.parse(made.stdout) as {
						id: string
						name: string
						model: { id: string }
					}
					const project = yield* Effect.promise(() =>
						agentProjectFiles(agent, "http://localhost:1337"),
					)
					for (const [file, text] of Object.entries(project.files)) {
						const dest = path.join(root, file)
						yield* fs.makeDirectory(path.dirname(dest), { recursive: true })
						yield* fs.writeFileString(dest, text)
					}
					const apply = (...args: Array<string>) =>
						cli.run(["apply", "--lock-file", path.join(root, "checkfu-lock.json"), ...args], {
							fileSystem: NodeFileSystem.layer,
						})
					expect(plan(yield* apply("--dry-run"))[0]).toMatchObject({
						action: "unchanged",
						id: agent.id,
					})
					const source = path.join(root, project.definitionFile)
					const markdown = yield* fs.readFileString(source)
					yield* fs.writeFileString(source, markdown.replaceAll("\n", "\r\n"))
					expect(plan(yield* apply("--dry-run"))[0]).toMatchObject({
						action: "unchanged",
						id: agent.id,
					})
					yield* fs.writeFileString(
						source,
						markdown
							.replace("Write the report.\nCite sources.", "Answer briefly.")
							.replace("  queue: nightly", "  region: eu"),
					)
					expect(plan(yield* apply("--yes"))[0]).toMatchObject({ action: "update", id: agent.id })
					const updated = yield* cli.run(["agents", "retrieve", "--agent-id", agent.id])
					const agentV2 = JSON.parse(updated.stdout)
					expect(agentV2).toMatchObject({
						id: agent.id,
						version: 2,
						system: "Answer briefly.",
						metadata: { team: "reports", region: "eu" },
						mcp_servers: mcpServers,
						tools,
					})
					expect(agentV2.metadata).not.toHaveProperty("queue")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("applies an on-demand deployment and edits its schedule under the same lock", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lockFile = path.join(root, "checkfu-lock.json")
					const automation = path.join(root, "automation.yaml")
					const fileSystem = NodeFileSystem.layer
					const apply = (...flags: ReadonlyArray<string>) =>
						cli.run(["apply", "--lock-file", lockFile, ...flags, root], { fileSystem })
					yield* fs.writeFileString(
						path.join(root, "agent.yaml"),
						"name: Reporter\nmodel: fixture-model\n",
					)
					yield* fs.writeFileString(path.join(root, "environment.yaml"), "name: Cloud\n")
					const descriptor =
						[
							"type: automation",
							"name: Report",
							"agent: ./agent.yaml",
							"environment_id: ./environment.yaml",
							"initial_events: [{type: user.message, content: [{type: text, text: Draft a report.}]}]",
						].join("\n") + "\n"
					yield* fs.writeFileString(automation, descriptor)
					const created = plan(yield* apply("--yes")).find(
						({ file }) => file === "./automation.yaml",
					)
					expect(created?.action).toBe("create")
					const id = created!.id!
					const firstLock = yield* fs.readFileString(lockFile)
					const read = () => cli.run(["automations", "retrieve", "--automation-id", id])
					expect(JSON.parse((yield* read()).stdout)).toMatchObject({
						id,
						schedule: null,
						revision: 1,
					})
					yield* fs.writeFileString(automation, descriptor + "schedule: null\n")
					expect(
						plan(yield* apply("--yes")).find(({ id: current }) => current === id)?.action,
					).toBe("unchanged")
					expect(yield* fs.readFileString(lockFile)).toBe(firstLock)
					yield* fs.writeFileString(
						automation,
						descriptor + "schedule: {type: cron, expression: '0 9 * * *', timezone: UTC}\n",
					)
					expect(
						plan(yield* apply("--yes")).find(({ id: current }) => current === id)?.action,
					).toBe("update")
					expect(JSON.parse((yield* read()).stdout)).toMatchObject({
						id,
						schedule: { type: "cron", timezone: "UTC" },
						revision: 2,
					})
					yield* fs.writeFileString(automation, descriptor)
					expect(
						plan(yield* apply("--yes")).find(({ id: current }) => current === id)?.action,
					).toBe("update")
					expect(JSON.parse((yield* read()).stdout)).toMatchObject({
						id,
						schedule: null,
						revision: 3,
					})
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})

	it("reuses the original create request after the deployment commits and the response is lost", async () => {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lockFile = path.join(root, "checkfu-lock.json")
					const file = path.join(root, "agent.yaml")
					yield* fs.writeFileString(file, "name: Support\nmodel: fixture-model\n")
					const keys: Array<string | null> = []
					const attempts = ["apply", "--yes", "--lock-file", lockFile, file]
					const options = {
						fileSystem: NodeFileSystem.layer,
						interceptFetch: async (
							next: (request: Request) => Promise<Response>,
							request: Request,
						) => {
							if (request.method !== "POST") {
								return next(request)
							}
							keys.push(request.headers.get("Idempotency-Key"))
							const response = await next(request)
							if (keys.length === 1) {
								expect(response.status).toBe(201)
								throw new Error("lost response")
							}
							return response
						},
					}
					expect((yield* cli.run(attempts, options)).exitCode).toBe(RETRY_EXIT_CODE)
					const pendingText = yield* fs.readFileString(lockFile)
					const second = yield* cli.run(["workspaces", "create", "--name", "second"])
					expect(second.exitCode, second.stderr).toBe(0)
					const wrongWorkspace = yield* cli.run([...attempts, "--force"], {
						...options,
						env: {
							CHECKFU_API_KEY: TEST_API_KEY,
							CHECKFU_WORKSPACE: (JSON.parse(second.stdout) as { readonly id: string }).id,
						},
					})
					expect(wrongWorkspace.exitCode).toBe(USAGE_EXIT_CODE)
					expect(wrongWorkspace.stderr).toContain("another workspace")
					expect(keys).toHaveLength(1)
					expect(yield* fs.readFileString(lockFile)).toBe(pendingText)
					const legacy = JSON.stringify({
						...JSON.parse(pendingText),
						version: 1,
						workspace_id: undefined,
					})
					yield* fs.writeFileString(lockFile, legacy)
					const ambiguous = yield* cli.run(attempts, options)
					expect(ambiguous.exitCode).toBe(USAGE_EXIT_CODE)
					expect(ambiguous.stderr).toContain("unconfirmed creates")
					expect(keys).toHaveLength(1)
					expect(yield* fs.readFileString(lockFile)).toBe(legacy)
					yield* fs.writeFileString(lockFile, pendingText)
					const pendingLock = yield* Schema.decodeEffect(ProjectLockfile)(pendingText)
					const original = "./agent.yaml"
					const copied = "./copy.yaml"
					const pending = pendingLock.pending_creates?.[original]
					if (pending === undefined) {
						throw new Error("The lock did not retain the pending create")
					}
					const duplicatePending = formatProjectLockfile({
						...pendingLock,
						pending_creates: { [original]: pending, [copied]: pending },
					})
					yield* fs.writeFileString(lockFile, duplicatePending)
					const duplicate = yield* cli.run(attempts, options)
					expect(duplicate.exitCode).toBe(USAGE_EXIT_CODE)
					expect(duplicate.stderr).toContain(`is owned by both ${original} and ${copied}.`)
					expect(yield* fs.readFileString(lockFile)).toBe(duplicatePending)
					expect(keys).toHaveLength(1)
					yield* fs.writeFileString(lockFile, pendingText)
					yield* fs.writeFileString(file, "name: Different\nmodel: fixture-model\n")
					expect((yield* cli.run(attempts, options)).stderr).toContain("awaiting confirmation")
					yield* fs.writeFileString(file, "name: Support\nmodel: fixture-model\n")
					expect(plan(yield* cli.run(attempts, options))[0]?.action).toBe("create")
					expect(keys).toHaveLength(2)
					expect(keys[0]).toMatch(/^cli_/)
					expect(keys[1]).toBe(keys[0])
					expect(JSON.parse(yield* fs.readFileString(lockFile))).not.toHaveProperty(
						"pending_creates",
					)
					const settled = yield* Schema.decodeEffect(ProjectLockfile)(
						yield* fs.readFileString(lockFile),
					)
					const id = settled.resources[original]?.id
					if (id === undefined) {
						throw new Error("The original path did not settle")
					}
					yield* fs.rename(file, path.join(root, copied))
					const copiedPending = formatProjectLockfile({
						...settled,
						pending_creates: { [copied]: pending },
					})
					yield* fs.writeFileString(lockFile, copiedPending)
					const outcome = yield* cli.run(
						["apply", "--yes", "--prune", "--force", "--lock-file", lockFile, root],
						options,
					)
					expect(outcome.exitCode).toBe(USAGE_EXIT_CODE)
					expect(outcome.stderr).toContain(`agent ${id}, already owned by ${original}.`)
					expect(yield* fs.readFileString(lockFile)).toBe(copiedPending)
					const retrieved = yield* cli.run(["agents", "retrieve", "--agent-id", id])
					expect(JSON.parse(retrieved.stdout)).toMatchObject({ id, archived_at: null })
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		)
	})
})
