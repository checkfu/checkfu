import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import type * as Schema from "effect/Schema"
import { parse, stringify } from "yaml"
import { RETRY_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunResult } from "./helpers/CliHarness.ts"

const makeProjectTestServer = makeTestServer().pipe(
	Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture-model"),
)

const rows = (result: CliRunResult) => {
	expect(result.exitCode, result.stderr).toBe(0)
	return JSON.parse(result.stdout) as ReadonlyArray<{
		readonly file: string
		readonly action?: string
		readonly kind?: string
		readonly reason?: string
		readonly id: string
	}>
}

const secret = "s3cret-token-never-in-a-file"

const createCredential = (
	cli: Effect.Success<typeof makeProjectTestServer>,
	vaultId: string,
	scope = { match: "exact", targets: ["https://status.example.com/mcp"] },
) =>
	Effect.gen(function* () {
		const credential = yield* cli.run(["vaults:credentials", "create", "--vault-id", vaultId], {
			stdin: JSON.stringify({
				display_name: "Status",
				auth: {
					type: "static_secret",
					scope,
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: secret,
				},
			}),
		})
		expect(credential.exitCode, credential.stderr).toBe(0)
		return (JSON.parse(credential.stdout) as { readonly id: string }).id
	})

describe("checkfu export (KIR-876)", () => {
	it("names what arrives empty or active and which files hold variable values, and stays quiet without them", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const options = { fileSystem: NodeFileSystem.layer }
					const create = (args: ReadonlyArray<string>, body: Schema.JsonObject) =>
						cli.run([...args, "create"], { stdin: JSON.stringify(body) }).pipe(
							Effect.map((result) => {
								expect(result.exitCode, result.stderr).toBe(0)
								return result
							}),
						)
					const notes = (args: ReadonlyArray<string> = []) =>
						Effect.gen(function* () {
							const target = yield* fs.makeTempDirectoryScoped()
							const { exitCode, stderr } = yield* cli.run(["export", target, ...args], options)
							expect(exitCode, stderr).toBe(0)
							return stderr
						})
					yield* create(["environments"], { name: "Plain", config: { type: "cloud" } })
					expect(yield* notes()).not.toMatch(/without their|variable/u)

					yield* create(["memory-stores"], { name: "Customer notes", description: "VIPs" })
					const vault = yield* create(["vaults"], { display_name: "Shop keys" })
					const vaultId = (JSON.parse(vault.stdout) as { readonly id: string }).id
					const credentialId = yield* createCredential(cli, vaultId)
					const machineId = yield* createCredential(cli, vaultId, {
						match: "prefix",
						targets: ["https://api.example.com/"],
					})
					const office = yield* create(["environments"], {
						name: "Office",
						config: {
							type: "cloud",
							env: { REGION: "value-of-region" },
							setup: {
								steps: [{ command: "make", env: { MODE: "value-of-mode" } }],
							},
						},
					})
					const failed = yield* cli.run(
						["export", yield* fs.makeTempDirectoryScoped(), "--include", "environments"],
						{
							fileSystem: Layer.succeed(FileSystem.FileSystem, {
								...fs,
								writeFileString: (file, contents, options) =>
									fs.writeFileString(
										file.endsWith(".yaml") ? file + "/missing" : file,
										contents,
										options,
									),
							}),
						},
					)
					expect(failed.exitCode).toBe(USAGE_EXIT_CODE)
					expect(failed.stderr).toContain("Could not write")
					expect(failed.stderr).toContain("./environments/office.yaml (REGION, MODE)")
					expect(failed.stderr).not.toContain("value-of-")
					const agent = yield* create(["agents"], {
						name: "Helper",
						model: "fixture-model",
						mcp_servers: [{ type: "url", name: "status", url: "https://status.example.com/mcp" }],
					})
					const nightly = yield* create(["automations"], {
						name: "Nightly report",
						vault_ids: [vaultId],
						mcp_server_credentials: [{ mcp_server_name: "status", credential_id: credentialId }],
						agent: JSON.parse(agent.stdout).id,
						environment_id: JSON.parse(office.stdout).id,
						schedule: { type: "cron", expression: "0 2 * * *", timezone: "UTC" },
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: "Write the report." }] },
						],
					})
					expect(yield* notes()).not.toContain("Paused Automations")
					const paused = yield* cli.run([
						"automations",
						"pause",
						"--automation-id",
						JSON.parse(nightly.stdout).id,
					])
					expect(paused.exitCode, paused.stderr).toBe(0)
					yield* create(["automations"], {
						name: "Publish",
						start: "publish",
						nodes: {
							publish: {
								type: "http",
								method: "GET",
								url: "https://status.example.com/mcp",
								credential: {
									vault_id: vaultId,
									credential_id: credentialId,
								},
								then: { out: null, error: null },
							},
						},
					})
					yield* create(["automations"], {
						name: "Worker",
						agent: JSON.parse(agent.stdout).id,
						environment_id: JSON.parse(office.stdout).id,
						start: "run",
						nodes: {
							run: {
								type: "agent",
								prompt: "Report",
								vault_ids: [vaultId],
								machine_credentials: [{ env: "REPORT_TOKEN", credential_id: machineId }],
								then: { done: null, error: null, needs_action: null },
							},
						},
					})
					const all = yield* notes()
					const credentialNote =
						all.split("\n").find((line) => line.includes("Vault and credential IDs")) ?? ""
					expect(credentialNote.split("./automations/worker.yaml")).toHaveLength(2)
					expect(credentialNote.split("./automations/nightly-report.yaml")).toHaveLength(2)
					expect(all).toContain("Vault and credential IDs")
					expect(all).toContain("./automations/publish.yaml")
					expect(all).not.toContain(credentialId)
					expect(all).not.toContain(machineId)
					expect(all).not.toContain(secret)
					expect(all).toContain("Memory Stores are written without their memories: Customer notes.")
					expect(all).toContain("checkfu memory-stores:memories create")
					expect(all).toContain("Vaults are written without their credentials: Shop keys.")
					expect(all).toContain("checkfu vaults:credentials create")
					expect(all.split("./environments/office.yaml (REGION, MODE)")).toHaveLength(2)
					expect(all).toContain("Paused Automations are written without the pause: Nightly report.")
					expect(all).toContain("creates them active")
					expect(all).not.toContain("plain.yaml")
					expect(all).not.toContain("value-of-")
					const vaults = yield* notes(["--include", "vaults"])
					expect(vaults).toContain("Shop keys")
					expect(vaults).not.toContain("Customer notes")
				}),
			).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
		))

	it("writes the files and lockfile apply reads: unchanged on the same workspace, a create each on an empty one, no secret", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const options = { fileSystem: NodeFileSystem.layer }
					const source = yield* fs.makeTempDirectoryScoped()
					const write = (file: string, body: Schema.JsonObject) =>
						Effect.gen(function* () {
							yield* fs.makeDirectory(path.dirname(path.join(source, file)), { recursive: true })
							yield* fs.writeFileString(path.join(source, file), stringify(body))
						})
					yield* write("agents/reviewer.yaml", {
						name: "Reviewer",
						model: "fixture-model",
						system: "Review the change.",
					})
					yield* write("environments/base.yaml", { name: "Base" })
					yield* write("memory_stores/notes.yaml", {
						name: "Notes",
						description: "What we learned",
					})
					yield* write("vaults/ops.yaml", { display_name: "Ops" })
					yield* write("automations/nightly.yaml", {
						name: "Nightly review",
						agent: "../agents/reviewer.yaml",
						environment_id: "../environments/base.yaml",
						vault_ids: ["../vaults/ops.yaml"],
						resources: [{ type: "memory_store", memory_store_id: "../memory_stores/notes.yaml" }],
						initial_events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "Review what changed today." }],
							},
						],
					})
					const created = rows(
						yield* cli.run(
							["apply", "--lock-file", path.join(source, "checkfu-lock.json"), "--yes", source],
							options,
						),
					)
					expect(created.map(({ action }) => action)).toEqual([
						"create",
						"create",
						"create",
						"create",
						"create",
					])
					const reviewer = created.find(({ file }) => file === "./agents/reviewer.yaml")?.id ?? ""
					const edited = yield* cli.run(
						["agents", "update", "--agent-id", reviewer, "--current-version", "1"],
						{ stdin: JSON.stringify({ system: "Review the change and its tests." }) },
					)
					expect(edited.exitCode, edited.stderr).toBe(0)

					const dashboard = rows(
						yield* cli.run(["agents", "create", "--name", "Made in the dashboard"], {
							stdin: JSON.stringify({ model: "fixture-model" }),
						}),
					)
					expect(dashboard).toBeDefined()
					const vault = yield* cli.run(["vaults", "create", "--display-name", "Keys"])
					expect(vault.exitCode, vault.stderr).toBe(0)
					const { id: vaultId } = JSON.parse(vault.stdout) as { readonly id: string }
					yield* createCredential(cli, vaultId)

					const target = yield* fs.makeTempDirectoryScoped()
					const requests: Array<string> = []
					const result = yield* cli.run(["export", target], {
						...options,
						interceptFetch: (next, request) => {
							const url = new URL(request.url)
							requests.push(url.pathname)
							if (url.searchParams.has("limit")) {
								url.searchParams.set("limit", "1")
							}
							return next(new Request(url, request))
						},
					})
					expect(result.stderr).toContain("Skipped channels")
					expect(result.stderr).toContain("Not exported: Artifacts, Files, Eval Sets, Goals")
					const exported = rows(result)
					expect(exported.map(({ file }) => file).sort()).toEqual([
						"./agents/made-in-the-dashboard.yaml",
						"./agents/reviewer.yaml",
						"./automations/nightly-review.yaml",
						"./environments/base.yaml",
						"./memory_stores/notes.yaml",
						"./vaults/keys.yaml",
						"./vaults/ops.yaml",
					])
					const nightly = yield* fs.readFileString(
						path.join(target, "automations/nightly-review.yaml"),
					)
					expect(nightly).toContain("agent:\n  path: ../agents/reviewer.yaml\n  version: 1\n")
					expect(nightly).toContain("environment_id: ../environments/base.yaml")

					const lockFile = path.join(target, "checkfu-lock.json")
					const again = rows(yield* cli.run(["apply", "--dry-run", target], options))
					expect(again.map(({ file, action }) => `${action} ${file}`).sort()).toEqual(
						exported.map(({ file }) => `unchanged ${file}`).sort(),
					)

					const written = [...(yield* fs.readDirectory(target, { recursive: true }))].filter(
						(file) => file.endsWith(".yaml") || file.endsWith(".json"),
					)
					for (const file of written) {
						expect(yield* fs.readFileString(path.join(target, file))).not.toContain(secret)
					}

					const remote = yield* cli.run(
						["agents", "update", "--agent-id", reviewer, "--current-version", "2"],
						{ stdin: JSON.stringify({ system: "Changed after export." }) },
					)
					expect(remote.exitCode, remote.stderr).toBe(0)
					const drift = rows(
						yield* cli.run(["apply", "--lock-file", lockFile, "--dry-run", target], options),
					)
					expect(drift.find((row) => row.id === reviewer)).toMatchObject({
						action: "blocked",
						reason: expect.stringContaining("Remote configuration changed"),
					})
					const second = yield* cli.run(["workspaces", "create", "--name", "second"])
					expect(second.exitCode, second.stderr).toBe(0)
					const inSecond = {
						...options,
						env: {
							CHECKFU_API_KEY: TEST_API_KEY,
							CHECKFU_WORKSPACE: (JSON.parse(second.stdout) as { readonly id: string }).id,
						},
					}
					const elsewhere = rows(
						yield* cli.run(["apply", "--lock-file", lockFile, "--dry-run", target], inSecond),
					)
					expect(elsewhere.find((row) => row.id === reviewer)).toMatchObject({
						action: "blocked",
						reason: expect.stringContaining("belongs to another workspace, pass --lock-file"),
					})
					expect(requests.sort()).toEqual([
						"/v1/agents",
						"/v1/agents",
						"/v1/auth/verify",
						"/v1/automations",
						"/v1/budgets",
						"/v1/environments",
						"/v1/inbound_channels",
						"/v1/memory_stores",
						"/v1/vaults",
						"/v1/vaults",
						"/v1/webhooks",
					])

					const refused = yield* cli.run(["export", "--path", target], options)
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain("already exists")

					yield* fs.remove(lockFile)
					const empty = yield* makeProjectTestServer
					const fresh = rows(
						yield* empty.run(["apply", "--lock-file", lockFile, "--dry-run", target], options),
					)
					expect(fresh.map(({ file, action }) => `${action} ${file}`).sort()).toEqual(
						exported.map(({ file }) => `create ${file}`).sort(),
					)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("refuses a new selected file under another workspace's lock on the same host", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const lock = path.join(root, "checkfu-lock.json")
					const first = path.join(root, "first.yaml")
					const next = path.join(root, "next.yaml")
					const fileSystem = NodeFileSystem.layer
					const create = yield* cli.run(["workspaces", "create", "--name", "second"])
					expect(create.exitCode, create.stderr).toBe(0)
					const workspace = (JSON.parse(create.stdout) as { readonly id: string }).id
					const issued = yield* cli.run(["api-keys", "create"], {
						stdin: JSON.stringify({ name: "Scoped", workspace_id: workspace }),
					})
					expect(issued.exitCode, issued.stderr).toBe(0)
					const key = (JSON.parse(issued.stdout) as { readonly secret: string }).secret
					expect(key).toBeDefined()
					const scoped = { fileSystem, env: { CHECKFU_API_KEY: key } }
					yield* fs.writeFileString(first, "type: environment\nname: Original\n")
					yield* fs.writeFileString(next, "type: environment\nname: Another\n")
					const apply = ["apply", "--lock-file", lock]
					rows(yield* cli.run([...apply, "--yes", first], scoped))
					const before = yield* fs.readFileString(lock)
					const refused = yield* cli.run([...apply, "--yes", "--force", next], { fileSystem })
					expect(refused.exitCode, refused.stderr).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain("another workspace")
					expect(yield* fs.readFileString(lock)).toBe(before)
					expect(JSON.parse(before)).toMatchObject({ version: 3, workspace_id: workspace })
					expect(before).not.toContain(key)
					expect(
						rows(yield* cli.run([...apply, "--dry-run", "--force", next], { fileSystem })),
					).toMatchObject([{ action: "blocked" }])
					expect(JSON.parse((yield* cli.run(["environments", "list"])).stdout)).toMatchObject({
						data: [],
					})
					const oldServer = {
						...scoped,
						interceptFetch: (
							nextRequest: (request: Request) => Promise<Response>,
							request: Request,
						) =>
							new URL(request.url).pathname === "/v1/auth/verify"
								? Promise.resolve(Response.json({ type: "authentication_verified" }))
								: nextRequest(request),
					}
					const unknown = yield* cli.run([...apply, "--yes", next], oldServer)
					expect(unknown.exitCode).toBe(USAGE_EXIT_CODE)
					expect(unknown.stderr).toContain("did not identify its workspace")
					expect(yield* fs.readFileString(lock)).toBe(before)
					const legacy = JSON.stringify({
						...JSON.parse(before),
						version: 1,
						workspace_id: undefined,
					})
					yield* fs.writeFileString(lock, legacy)
					const wrong = yield* cli.run([...apply, "--yes", "--force", next], { fileSystem })
					expect(wrong.exitCode).toBe(USAGE_EXIT_CODE)
					expect(wrong.stderr).toContain("Cannot verify")
					expect(yield* fs.readFileString(lock)).toBe(legacy)
					expect(rows(yield* cli.run([...apply, "--dry-run", first], oldServer))).toMatchObject([
						{ action: "unchanged" },
					])
					rows(yield* cli.run([...apply, "--yes", next], scoped))
					expect(JSON.parse(yield* fs.readFileString(lock))).toMatchObject({
						version: 3,
						workspace_id: workspace,
					})
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("advises a lockfile for a second workspace that works as printed", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const fileSystem = NodeFileSystem.layer
					yield* cli.run(["environments", "create", "--name", "Office"])
					const above = yield* fs.makeTempDirectoryScoped()
					const project = path.relative(path.resolve(), path.join(above, "project"))
					rows(yield* cli.run(["export", project, "--include", "environments"], { fileSystem }))
					const second = yield* cli.run(["workspaces", "create", "--name", "second"])
					const inSecond = {
						fileSystem,
						env: {
							CHECKFU_API_KEY: TEST_API_KEY,
							CHECKFU_WORKSPACE: (JSON.parse(second.stdout) as { readonly id: string }).id,
						},
					}
					const printedLock = (text: string) =>
						JSON.parse(/--lock-file ("[^"]+")/u.exec(text)?.[1] ?? '""') as string
					const [blocked] = rows(yield* cli.run(["apply", project, "--dry-run"], inSecond))
					const advised = printedLock(blocked?.reason ?? "")
					expect(advised).toBe(path.join(project, "checkfu-lock.second.json"))
					const misplaced = yield* cli.run(
						[
							"apply",
							project,
							"--lock-file",
							path.join(above, "checkfu-lock.second.json"),
							"--dry-run",
						],
						inSecond,
					)
					expect(misplaced.stderr).toContain("nested project")
					for (const lock of [advised, printedLock(misplaced.stderr)]) {
						const plan = rows(
							yield* cli.run(["apply", project, "--lock-file", lock, "--dry-run"], inSecond),
						)
						expect(new Set(plan.map(({ action }) => action))).toEqual(new Set(["create"]))
					}
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it(
		"copies a workflow with its agent, environment, vault and child into a second workspace",
		{ timeout: 20_000 },
		() =>
			Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const cli = yield* makeProjectTestServer
						const fs = yield* FileSystem.FileSystem
						const path = yield* Path.Path
						const source = yield* fs.makeTempDirectoryScoped()
						const write = (file: string, body: Schema.JsonObject) =>
							Effect.gen(function* () {
								yield* fs.makeDirectory(path.dirname(path.join(source, file)), { recursive: true })
								yield* fs.writeFileString(path.join(source, file), stringify(body))
							})
						yield* write("memory_stores/notes.yaml", { name: "Notes" })
						yield* write("agents/writer.yaml", { name: "Writer", model: "fixture-model" })
						yield* write("environments/base.yaml", { name: "Base" })
						yield* write("environments/step.yaml", { name: "Step" })
						yield* write("vaults/ops.yaml", { display_name: "Ops" })
						yield* write("vaults/step.yaml", { display_name: "Step" })
						yield* write("automations/child.yaml", {
							name: "Child",
							start: "done",
							nodes: { done: { type: "end", result: "{{trigger.body.title}}" } },
						})
						yield* write("automations/parent.yaml", {
							name: "Parent",
							start: "write",
							environment_id: "../environments/base.yaml",
							vault_ids: ["../vaults/ops.yaml"],
							nodes: {
								write: {
									type: "agent",
									agent: "../agents/writer.yaml",
									prompt: "Write about {{trigger.body.title}}",
									resources: [
										{ type: "memory_store", memory_store_id: "../memory_stores/notes.yaml" },
									],
									environment_id: "../environments/step.yaml",
									vault_ids: ["../vaults/ops.yaml", "../vaults/step.yaml"],
									then: { done: "many", needs_action: null, error: null },
								},
								many: {
									type: "batch",
									agent: "../agents/writer.yaml",
									items: "{{trigger.body.titles}}",
									prompt: "Write about {{trigger.item}}",
									environment_id: "../environments/step.yaml",
									then: { out: "delegate", error: null },
								},
								delegate: {
									type: "run",
									automation_id: "./child.yaml",
									input: { title: "{{trigger.body.title}}" },
									then: { out: null, error: null },
								},
							},
						})
						const fileSystem = NodeFileSystem.layer
						const made = rows(
							yield* cli.run(
								["apply", "--lock-file", path.join(source, "checkfu-lock.json"), "--yes", source],
								{ fileSystem },
							),
						)
						const target = yield* fs.makeTempDirectoryScoped()
						const exported = rows(yield* cli.run(["export", target], { fileSystem }))
						expect(exported).toHaveLength(made.length)

						const second = yield* cli.run(["workspaces", "create", "--name", "second"])
						expect(second.exitCode, second.stderr).toBe(0)
						const inSecond = {
							fileSystem,
							env: {
								CHECKFU_API_KEY: TEST_API_KEY,
								CHECKFU_WORKSPACE: (JSON.parse(second.stdout) as { readonly id: string }).id,
							},
						}
						const lock = path.join(target, "checkfu-lock.second.json")
						const apply = ["apply", "--lock-file", lock, target]
						const copied = rows(yield* cli.run([...apply, "--yes"], inSecond))
						expect(copied.map(({ file, action }) => `${action} ${file}`).sort()).toEqual(
							exported.map(({ file }) => `create ${file}`).sort(),
						)
						const idOf = (all: typeof copied, file: string) =>
							all.find((row) => row.file === file)?.id ?? file
						const parent = yield* cli.run(
							[
								"automations",
								"retrieve",
								"--automation-id",
								idOf(copied, "./automations/parent.yaml"),
							],
							inSecond,
						)
						expect(parent.exitCode, parent.stderr).toBe(0)
						expect(JSON.parse(parent.stdout)).toMatchObject({
							environment_id: idOf(copied, "./environments/base.yaml"),
							vault_ids: [idOf(copied, "./vaults/ops.yaml")],
							nodes: {
								write: {
									agent: { id: idOf(copied, "./agents/writer.yaml") },
									resources: [
										{
											type: "memory_store",
											memory_store_id: idOf(copied, "./memory_stores/notes.yaml"),
										},
									],
									environment_id: idOf(copied, "./environments/step.yaml"),
									vault_ids: [
										idOf(copied, "./vaults/ops.yaml"),
										idOf(copied, "./vaults/step.yaml"),
									],
								},
								many: { environment_id: idOf(copied, "./environments/step.yaml") },
								delegate: { automation_id: idOf(copied, "./automations/child.yaml") },
							},
						})
						for (const { file, id } of exported) {
							expect(idOf(copied, file)).not.toBe(id)
							expect(parent.stdout).not.toContain(id)
						}
						const again = rows(yield* cli.run([...apply, "--dry-run"], inSecond))
						expect(new Set(again.map(({ action }) => action))).toEqual(new Set(["unchanged"]))
					}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
				),
			),
	)

	it("keeps duplicate names distinct, skips archived agents and refuses incomplete lists", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const target = yield* fs.makeTempDirectoryScoped()
					const args = ["export", "--path", target, "--include", "agents"]
					const fileSystem = NodeFileSystem.layer
					const incomplete = yield* cli.run(args, {
						fileSystem,
						interceptFetch: (next, request) =>
							new URL(request.url).pathname === "/v1/agents"
								? Promise.resolve(Response.json({ type: "list", data: [], next_page: "1:more" }))
								: next(request),
					})
					expect(incomplete.exitCode, incomplete.stderr).toBe(USAGE_EXIT_CODE)
					expect(incomplete.stderr).toContain("Listing exceeded")
					expect(yield* fs.readDirectory(target)).toEqual([])
					for (const name of ["Duplicate", "Duplicate", "Archived"]) {
						const created = yield* cli.run([
							"agents",
							"create",
							"--name",
							name,
							"--model",
							"fixture-model",
						])
						expect(created.exitCode, created.stderr).toBe(0)
						if (name === "Archived") {
							const { id } = JSON.parse(created.stdout) as { id: string }
							const archived = yield* cli.run(["agents", "archive", "--agent-id", id])
							expect(archived.exitCode, archived.stderr).toBe(0)
						}
					}
					const exported = rows(yield* cli.run(args, { fileSystem }))
					expect(exported).toHaveLength(2)
					expect(new Set(exported.map(({ id }) => id)).size).toBe(2)
					expect(exported.map(({ file }) => file)).toContain("./agents/duplicate.yaml")
					expect(
						exported.some(({ file, id }) => file === `./agents/duplicate-${id.slice(-8)}.yaml`),
					).toBe(true)
					const lock = path.join(target, "checkfu-lock.json")
					const preview = rows(
						yield* cli.run(["apply", "--lock-file", lock, "--dry-run", target], { fileSystem }),
					)
					expect(preview.map(({ action }) => action)).toEqual(["unchanged", "unchanged"])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it.each(["fixed", "following"])(
		"keeps a %s Agent profile through workspace export and apply",
		(mode) =>
			Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const cli = yield* makeProjectTestServer
						const fs = yield* FileSystem.FileSystem
						const path = yield* Path.Path
						const options = { fileSystem: NodeFileSystem.layer }
						const source = yield* fs.makeTempDirectoryScoped()
						const apply = (dir: string, flag = "--yes") =>
							cli.run(
								["apply", "--lock-file", path.join(dir, "checkfu-lock.json"), flag, dir],
								options,
							)
						yield* fs.writeFileString(
							path.join(source, "agent.yaml"),
							"name: Reporter\nmodel: fixture-model\n",
						)
						const id = rows(yield* apply(source))[0]?.id ?? ""
						const profile = yield* cli.run([
							"agents",
							"create-profile",
							"--agent-id",
							id,
							"--name",
							"stable",
							...(mode === "fixed" ? ["--at-version", "1"] : ["--follow", "latest"]),
						])
						expect(profile.exitCode, profile.stderr).toBe(0)
						yield* fs.writeFileString(path.join(source, "environment.yaml"), "name: Cloud\n")
						yield* fs.writeFileString(
							path.join(source, "automation.yaml"),
							stringify({
								name: "Report",
								agent: { path: "./agent.yaml", profile: "stable" },
								environment_id: "./environment.yaml",
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: "Report" }] },
								],
							}),
						)
						const automation =
							rows(yield* apply(source)).find((row) => row.file === "./automation.yaml")?.id ?? ""
						if (mode === "fixed") {
							const result = yield* cli.run(
								["agents", "update", "--agent-id", id, "--current-version", "1"],
								{ stdin: JSON.stringify({ system: "Changed." }) },
							)
							expect(result.exitCode, result.stderr).toBe(0)
						}
						const retrieve = () =>
							Effect.gen(function* () {
								const result = yield* cli.run([
									"automations",
									"retrieve",
									"--automation-id",
									automation,
								])
								expect(result.exitCode, result.stderr).toBe(0)
								return JSON.parse(result.stdout) as {
									readonly revision: number
									readonly agent: unknown
								}
							})
						const before = yield* retrieve()
						const target = yield* fs.makeTempDirectoryScoped()
						const readAgent = (dir: string) =>
							Effect.gen(function* () {
								const yaml = yield* fs.readFileString(path.join(dir, "automations/report.yaml"))
								return (parse(yaml) as { readonly agent: unknown }).agent
							})
						const result = yield* cli.run(["export", "--path", target], options)
						const exported = rows(result)
						expect(result.stderr).toContain("Agent profiles")
						expect(result.stderr).toContain("./automations/report.yaml")
						expect(yield* readAgent(target)).toEqual({
							path: "../agents/reporter.yaml",
							profile: "stable",
						})
						for (const flag of ["--dry-run", "--yes"]) {
							const plan = rows(yield* apply(target, flag))
							expect(plan).toHaveLength(exported.length)
							expect(plan.every((row) => row.action === "unchanged")).toBe(true)
						}
						const after = yield* retrieve()
						expect(after.revision).toBe(before.revision)
						expect(after.agent).toEqual(before.agent)
						expect(after.agent).toEqual({
							id,
							profile: "stable",
							version: 1,
						})
						expect(after.revision).toBeDefined()
						const partial = yield* fs.makeTempDirectoryScoped()
						rows(yield* cli.run(["export", "--path", partial, "--include", "automations"], options))
						expect(yield* readAgent(partial)).toEqual({ type: "agent", id, profile: "stable" })
						const second = yield* cli.run(["workspaces", "create", "--name", "second"])
						const inSecond = {
							...options,
							env: {
								CHECKFU_API_KEY: TEST_API_KEY,
								CHECKFU_WORKSPACE: (JSON.parse(second.stdout) as { readonly id: string }).id,
							},
						}
						const copy = ["apply", "--lock-file", path.join(target, "checkfu-lock.second.json")]
						const preview = () =>
							cli.run([...copy, target, "--dry-run"], inSecond).pipe(Effect.map(rows))
						const blocked = (yield* preview()).find(
							(row) => row.file === "./automations/report.yaml",
						)
						expect(blocked?.action).toBe("blocked")
						expect(blocked?.reason).toContain("stable")
						const attempt = yield* cli.run([...copy, target, "--yes"], inSecond)
						expect(attempt.exitCode).toBe(USAGE_EXIT_CODE)
						const empty = yield* cli.run(["agents", "list"], inSecond)
						expect(JSON.parse(empty.stdout)).toMatchObject({ data: [] })
						const agent =
							rows(
								yield* cli.run(
									[...copy, path.join(target, "agents/reporter.yaml"), "--yes"],
									inSecond,
								),
							)[0]?.id ?? ""
						expect(
							(yield* preview()).find((row) => row.file === "./automations/report.yaml")?.action,
						).toBe("blocked")
						const publish = yield* cli.run(
							[
								"agents",
								"create-profile",
								"--agent-id",
								agent,
								"--name",
								"stable",
								...(mode === "fixed" ? ["--at-version", "1"] : ["--follow", "latest"]),
							],
							inSecond,
						)
						expect(publish.exitCode, publish.stderr).toBe(0)
						const copied = rows(yield* cli.run([...copy, target, "--yes"], inSecond)).find(
							(row) => row.file === "./automations/report.yaml",
						)
						const live = yield* cli.run(
							["automations", "retrieve", "--automation-id", copied?.id ?? ""],
							inSecond,
						)
						expect(JSON.parse(live.stdout)).toMatchObject({
							agent: { id: agent, profile: "stable" },
						})
						expect((yield* preview()).every((row) => row.action === "unchanged")).toBe(true)
					}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
				),
			),
	)

	it("keeps pinned subagent cycles readable alongside ordinary file references", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const target = yield* fs.makeTempDirectoryScoped()
					const options = { fileSystem: NodeFileSystem.layer }
					const create = (name: string) =>
						cli.run(["agents", "create", "--name", name, "--model", "gpt-4o-mini"]).pipe(
							Effect.map((result) => {
								expect(result.exitCode, result.stderr).toBe(0)
								return (JSON.parse(result.stdout) as { readonly id: string }).id
							}),
						)
					const list = (id: string, ...children: Array<string>) =>
						cli
							.run(["agents", "update", "--agent-id", id], {
								stdin: JSON.stringify({
									version: 1,
									subagents: {
										max_concurrent: 1,
										agents: children.map((agent_id) => ({ agent_id, version: 1 })),
									},
								}),
							})
							.pipe(Effect.map((result) => expect(result.exitCode, result.stderr).toBe(0)))
					const lead = yield* create("Lead")
					const helper = yield* create("Helper")
					const reader = yield* create("Reader")
					yield* list(lead, lead, helper, reader)
					yield* list(helper, lead)

					const exported = yield* cli.run(["export", target, "--include", "agents"], options)
					expect(rows(exported)).toHaveLength(3)
					const plan = rows(yield* cli.run(["apply", "--dry-run", target], options))
					expect(plan.map(({ action }) => action)).toEqual(["unchanged", "unchanged", "unchanged"])
					const read = (file: string) => fs.readFileString(path.join(target, "agents", file))
					expect(parse(yield* read("lead.yaml"))).toMatchObject({
						subagents: {
							agents: [
								{ agent_id: lead, version: 1 },
								{ agent_id: helper, version: 1 },
								{ agent_id: "../agents/reader.yaml" },
							],
						},
					})
					expect(parse(yield* read("helper.yaml"))).toMatchObject({
						subagents: { agents: [{ agent_id: lead, version: 1 }] },
					})
					expect(exported.stderr).toContain("./agents/lead.yaml")
					expect(exported.stderr).toContain("./agents/helper.yaml")
					expect(exported.stderr).not.toContain("./agents/reader.yaml")
					expect(exported.stderr).not.toContain(lead)
					expect(exported.stderr).not.toContain(helper)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("applies an agent that lists another's file as its subagent, and exports it the same way", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer().pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const options = { fileSystem: NodeFileSystem.layer }
					const root = yield* fs.makeTempDirectoryScoped()
					const helper = path.join(root, "agents/helper.yaml")
					const write = (file: string, body: Schema.JsonObject) =>
						fs.writeFileString(file, `model: gpt-4o-mini\n${stringify(body)}`)
					const listing = (agent_id: string) => ({
						subagents: { max_concurrent: 1, agents: [{ agent_id }] },
					})
					yield* fs.makeDirectory(path.join(root, "agents"))
					yield* write(helper, { name: "Helper" })
					yield* write(path.join(root, "agents/lead.yaml"), {
						name: "Lead",
						...listing("./helper.yaml"),
					})
					const lockFile = path.join(root, "checkfu-lock.json")
					const apply = (...args: ReadonlyArray<string>) =>
						cli.run(["apply", "--lock-file", lockFile, ...args, root], options)
					const actions = (result: CliRunResult) =>
						rows(result).map(({ file, action }) => `${action} ${file}`)

					let creates = 0
					const interrupted = yield* cli.run(["apply", "--lock-file", lockFile, "--yes", root], {
						...options,
						interceptFetch: async (next, request) => {
							const response = await next(request)
							if (request.method === "POST" && ++creates === 2) {
								throw new Error("lost response")
							}
							return response
						},
					})
					expect(interrupted.exitCode).toBe(RETRY_EXIT_CODE)
					expect(actions(yield* apply("--yes"))).toEqual([
						"unchanged ./agents/helper.yaml",
						"create ./agents/lead.yaml",
					])
					yield* write(helper, { name: "Helper", system: "Be brief." })
					expect(actions(yield* apply("--yes"))).toEqual([
						"update ./agents/helper.yaml",
						"update ./agents/lead.yaml",
					])
					expect(actions(yield* apply("--dry-run"))).toEqual([
						"unchanged ./agents/helper.yaml",
						"unchanged ./agents/lead.yaml",
					])

					const target = yield* fs.makeTempDirectoryScoped()
					rows(yield* cli.run(["export", target, "--include", "agents"], options))
					expect(
						parse(yield* fs.readFileString(path.join(target, "agents/lead.yaml"))),
					).toMatchObject(listing("../agents/helper.yaml"))
					expect(actions(yield* cli.run(["apply", "--dry-run", target], options)).sort()).toEqual([
						"unchanged ./agents/helper.yaml",
						"unchanged ./agents/lead.yaml",
					])

					yield* write(helper, { name: "Helper", ...listing("./lead.yaml") })
					const loop = yield* apply("--dry-run")
					expect(loop.exitCode).toBe(USAGE_EXIT_CODE)
					expect(loop.stderr).toContain("cannot be its own subagent")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("says what a project holds when a folder has no project files", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const empty = yield* cli.run(
						["apply", "--lock-file", path.join(root, "checkfu-lock.json"), "--dry-run", root],
						{ fileSystem: NodeFileSystem.layer },
					)
					expect(empty.exitCode).toBe(USAGE_EXIT_CODE)
					expect(empty.stderr).toContain("checkfu export <folder>")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("applies an agent that mounts a memory store by its file, exports it the same way, and resolves the file again for a second lock file", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer().pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const options = { fileSystem: NodeFileSystem.layer }
					const root = yield* fs.makeTempDirectoryScoped()
					const mounts = (memory_store_id: string) => ({
						memory_stores: [
							{ type: "memory_store", memory_store_id, access: "read_only" },
							{ type: "default" },
						],
					})
					yield* fs.makeDirectory(path.join(root, "agents"))
					yield* fs.makeDirectory(path.join(root, "memory_stores"))
					yield* fs.writeFileString(path.join(root, "memory_stores/notes.yaml"), "name: Notes\n")
					yield* fs.writeFileString(
						path.join(root, "agents/keeper.yaml"),
						stringify({
							name: "Keeper",
							model: "gpt-4o-mini",
							...mounts("../memory_stores/notes.yaml"),
						}),
					)
					const apply = (lock: string, ...args: ReadonlyArray<string>) =>
						cli.run(["apply", "--lock-file", path.join(root, lock), ...args, root], options)
					const actions = (result: CliRunResult) =>
						rows(result)
							.map(({ file, action }) => `${action} ${file}`)
							.sort()
					const applied = (lock: string) =>
						Effect.gen(function* () {
							const { resources } = JSON.parse(yield* fs.readFileString(path.join(root, lock))) as {
								readonly resources: Readonly<Record<string, { readonly id: string }>>
							}
							const agent = resources["./agents/keeper.yaml"]?.id ?? ""
							const store = resources["./memory_stores/notes.yaml"]?.id ?? ""
							const result = yield* cli.run(["agents", "retrieve", "--agent-id", agent])
							expect(result.exitCode, result.stderr).toBe(0)
							expect(JSON.parse(result.stdout)).toMatchObject(mounts(store))
							return { agent, store }
						})

					expect(actions(yield* apply("checkfu-lock.json", "--yes"))).toEqual([
						"create ./agents/keeper.yaml",
						"create ./memory_stores/notes.yaml",
					])
					const unchanged = [
						"unchanged ./agents/keeper.yaml",
						"unchanged ./memory_stores/notes.yaml",
					]
					expect(actions(yield* apply("checkfu-lock.json", "--yes"))).toEqual(unchanged)
					const first = yield* applied("checkfu-lock.json")

					const target = yield* fs.makeTempDirectoryScoped()
					rows(yield* cli.run(["export", target, "--include", "agents,memory_stores"], options))
					expect(
						parse(yield* fs.readFileString(path.join(target, "agents/keeper.yaml"))),
					).toMatchObject(mounts("../memory_stores/notes.yaml"))
					expect(actions(yield* cli.run(["apply", "--dry-run", target], options))).toEqual(
						unchanged,
					)

					expect(actions(yield* apply("checkfu-lock.second.json", "--yes", "--force"))).toEqual([
						"create ./agents/keeper.yaml",
						"create ./memory_stores/notes.yaml",
					])
					const second = yield* applied("checkfu-lock.second.json")
					expect(second.store).not.toBe(first.store)
					expect(second.agent).not.toBe(first.agent)

					yield* fs.writeFileString(
						path.join(root, "agents/keeper.yaml"),
						stringify({
							name: "Keeper",
							model: "gpt-4o-mini",
							...mounts("../memory_stores/missing.yaml"),
						}),
					)
					const missing = yield* apply("checkfu-lock.json", "--dry-run")
					expect(missing.exitCode).toBe(USAGE_EXIT_CODE)
					expect(missing.stderr).toContain(
						"memory_stores[0].memory_store_id must reference an existing memory_store file inside the project (../memory_stores/missing.yaml)",
					)

					yield* fs.writeFileString(
						path.join(root, "agents/other.yaml"),
						stringify({ type: "agent", name: "Other", model: "gpt-4o-mini" }),
					)
					yield* fs.writeFileString(
						path.join(root, "agents/keeper.yaml"),
						stringify({ name: "Keeper", model: "gpt-4o-mini", ...mounts("./other.yaml") }),
					)
					const wrongKind = yield* apply("checkfu-lock.json", "--dry-run")
					expect(wrongKind.exitCode).toBe(USAGE_EXIT_CODE)
					expect(wrongKind.stderr).toContain(
						"./agents/keeper.yaml: memory_stores[0].memory_store_id must name a file of type memory_store, but ./agents/other.yaml is of type agent.",
					)
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))

	it("refuses unknown directories in --include", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const target = yield* fs.makeTempDirectoryScoped()
					const refused = yield* cli.run(
						["export", "--path", target, "--include", "agents,unknown"],
						{
							fileSystem: NodeFileSystem.layer,
						},
					)
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain("unknown is not one of them")
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		))
})

it("refuses a late export before writing YAML if another export finished during listing", () =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeProjectTestServer
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const target = yield* fs.makeTempDirectoryScoped()
				const options = { fileSystem: NodeFileSystem.layer }
				const lock = path.join(target, "checkfu-lock.json")
				const agent = yield* cli.run([
					"agents",
					"create",
					"--name",
					"Agent",
					"--model",
					"fixture-model",
				])
				expect(agent.exitCode, agent.stderr).toBe(0)
				const environment = yield* cli.run(["environments", "create", "--name", "Base"])
				expect(environment.exitCode, environment.stderr).toBe(0)
				const listing = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				const delayed = yield* Effect.forkScoped(
					cli.run(["export", "--path", target, "--include", "agents"], {
						...options,
						interceptFetch: async (next, request) => {
							listing.resolve()
							await release.promise
							return next(request)
						},
					}),
				)
				try {
					yield* Effect.promise(() => listing.promise)
					rows(yield* cli.run(["export", "--path", target, "--include", "environments"], options))
					const before = yield* fs.readFileString(lock)
					release.resolve()
					const refused = yield* Fiber.join(delayed)
					expect(refused.exitCode, refused.stderr).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain("already exists")
					expect(yield* fs.readFileString(lock)).toBe(before)
					expect(yield* fs.exists(path.join(target, "agents"))).toBe(false)
					const preview = rows(
						yield* cli.run(["apply", "--lock-file", lock, "--dry-run", target], options),
					)
					expect(preview.map(({ action }) => action)).toEqual(["unchanged"])
					expect(yield* fs.readDirectory(path.join(target, ".checkfu-apply-locks"))).toEqual([])
				} finally {
					release.resolve()
					yield* Fiber.join(delayed)
				}
			}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
		),
	))

it.each(["apply", "export"])(
	"protects the project when %s owns the lock through a directory alias",
	(holder) =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeProjectTestServer
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const target = path.join(yield* fs.realPath(root), "project")
					const alias = path.join(root, "alias")
					yield* fs.makeDirectory(target)
					yield* fs.symlink(target, alias)
					const source = path.join(target, "new.yaml")
					yield* fs.writeFileString(source, "type: agent\nname: New\nmodel: fixture-model\n")
					const created = yield* cli.run(["environments", "create", "--name", "Base"])
					expect(created.exitCode, created.stderr).toBe(0)
					const apply = [
						"apply",
						"--yes",
						"--lock-file",
						path.join(target, "checkfu-lock.json"),
						source,
					]
					const exportArgs = ["export", "--path", alias, "--include", "environments"]
					const entered = Promise.withResolvers<void>()
					const release = Promise.withResolvers<void>()
					const block = () => {
						entered.resolve()
						return release.promise
					}
					const owner = yield* Effect.forkScoped(
						cli
							.run(holder === "apply" ? apply : exportArgs, {
								fileSystem: Layer.succeed(FileSystem.FileSystem, {
									...fs,
									writeFileString: (file, contents, options) => {
										const write = fs.writeFileString(file, contents, options)
										if (
											holder === "apply" &&
											file.endsWith("/.checkfu-apply-locks/checkfu-lock.json")
										) {
											return Effect.tap(write, () => Effect.promise(block))
										}
										return holder === "export" && file.endsWith(".yaml")
											? Effect.andThen(Effect.promise(block), write)
											: write
									},
								}),
							})
							.pipe(Effect.ensuring(Effect.sync(() => entered.resolve()))),
					)
					try {
						yield* Effect.promise(() => entered.promise)
						const refused = yield* cli.run(holder === "apply" ? exportArgs : apply, {
							fileSystem: NodeFileSystem.layer,
						})
						expect(refused.exitCode, refused.stderr).toBe(USAGE_EXIT_CODE)
						expect(refused.stderr).toContain("Another apply or export holds")
						expect(yield* fs.exists(path.join(target, "checkfu-lock.json"))).toBe(false)
						expect(yield* fs.exists(path.join(target, "environments/base.yaml"))).toBe(false)
					} finally {
						release.resolve()
						rows(yield* Fiber.join(owner))
					}
					expect(yield* fs.readDirectory(path.join(target, ".checkfu-apply-locks"))).toEqual([])
				}).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
			),
		),
)
