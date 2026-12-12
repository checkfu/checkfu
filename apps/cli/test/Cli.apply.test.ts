import { RETRY_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import { OpenApiDocumentFetch } from "@checkfu/api/Http/OpenApiTools"
import { agentProjectFiles, parseProjectDocument } from "@checkfu/authoring/document"
import type { JsonAgent, JsonEnvironment } from "@checkfu/sdk/client"
import { ProjectLockfile, formatProjectLockfile } from "@checkfu/authoring/lockfile"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import { stringify } from "yaml"
import { fingerprint } from "../src/Project/Resources.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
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
					expect(help.stdout).toContain("Vault definitions")
					expect(help.stdout).toContain("checkfu apply . --dry-run")
					expect(help.stdout).toContain("Archive tracked Agents and Environments")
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

					yield* fs.remove(vaultFile)
					yield* fs.remove(storeFile)
					const blocked = yield* apply("--prune", "--force", "--yes")
					expect(blocked.exitCode).not.toBe(0)
					expect(blocked.stderr).toContain("Archive the resource explicitly")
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
						]),
					)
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
					const { harness } = saved
					if (harness !== "pi") {
						throw new Error("Expected the imported Agent to use its default harness.")
					}
					const project = yield* Effect.promise(() =>
						agentProjectFiles({ ...saved, harness }, "http://localhost:1337"),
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

					const replacement = { type: "cloud", networking: { type: "unrestricted" } }
					yield* write("Renamed Cloud", replacement)
					expect(plan(yield* apply("--yes"))).toMatchObject([{ action: "update" }])
					expect((yield* read()).config).toEqual(replacement)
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
						expect(requests).toEqual([`GET /v1/environments/${saved.id}`])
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
							expect(requests).toEqual([`GET /v1/environments/${saved.id}`])
							requests.length = 0
							const foreign = yield* cli.run(
								["--base-url", "https://alternate.example.test", ...apply],
								options,
							)
							expect(foreign.exitCode).toBe(USAGE_EXIT_CODE)
							expect(foreign.stderr).toContain(`belongs to ${baseUrl}`)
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
							expect(requests).toEqual([`GET /v1/environments/${saved.id}`])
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

	it("validates locally, creates resources, and reconciles the same resource IDs", async () => {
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
					for (const file of [agentFile, envFile]) {
						yield* fs.makeDirectory(path.dirname(file))
					}
					const agent = (prompt: string) =>
						`---\nname: Support\nmodel: fixture-model\n---\n\n${prompt}\n`
					yield* fs.writeFileString(agentFile, agent("Answer directly."))
					yield* fs.writeFileString(envFile, "name: Cloud\n")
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
					const invalid = yield* apply("--yes", root)
					expect(invalid.exitCode).toBe(USAGE_EXIT_CODE)
					expect(invalid.stderr).toContain("./agents/support.md")
					expect(invalid.stderr).toContain("harness")
					expect(yield* fs.exists(lockFile)).toBe(false)
					yield* fs.writeFileString(agentFile, agent("Answer directly."))

					const preview = plan(yield* apply("--dry-run", root))
					expect(preview).toMatchObject([
						{ file: "./agents/support.md", action: "create" },
						{ file: "./environments/cloud.yaml", action: "create" },
					])
					expect(yield* fs.exists(lockFile)).toBe(false)
					const needsConfirmation = yield* apply(root)
					expect(needsConfirmation.stderr).toContain("--yes")
					expect(yield* fs.exists(lockFile)).toBe(false)

					expect(
						plan(yield* apply("--yes", root)).map(({ file, action }) => ({
							file,
							action,
						})),
					).toMatchObject(preview.map(({ file, action }) => ({ file, action })))
					yield* fs.writeFileString(envFile, "name: Cloud\nconfig: {type: cloud}\n")
					const unchanged = plan(yield* apply())
					expect(unchanged.map(({ action }) => action)).toEqual(["unchanged", "unchanged"])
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

					yield* fs.writeFileString(agentFile, agent("Explain your answer."))
					const updatePreview = plan(yield* apply("--dry-run", agentFile))
					expect(updatePreview[0]).toMatchObject({
						changes: { system: { from: "Answer directly.", to: "Explain your answer." } },
					})
					expect(plan(yield* apply("--yes", agentFile))[0]).toEqual({
						file: "./agents/support.md",
						action: "update",
						id: agentId,
						fields: ["system"],
					})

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

					yield* fs.remove(agentFile)
					expect(plan(yield* apply("--yes", "--prune")).at(-1)).toEqual({
						file: "./agents/support.md",
						action: "archive",
						id: agentId,
					})
					const archived = yield* cli.run(["agents", "retrieve", "--agent-id", agentId])
					expect(JSON.parse(archived.stdout).archived_at).not.toBeNull()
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
