import assert from "node:assert/strict"
import { actionDocument, apiSetup, openApi } from "@checkfu/integrations/api"
import { Checkfu } from "@checkfu/sdk"
import { MAX_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { JsonObject } from "effect/Schema"
import { expect, it, vi } from "vitest"
import { checkCatalogCredential } from "../../api/src/Connection/CatalogCredential.ts"
import { OpenApiDocumentFetch, previewOpenApiToolset } from "../../api/src/Http/OpenApiTools.ts"
import { CustomToolFaults, OpenApiImporter } from "../../api/src/Http/ToolSchemas.ts"
import { importOpenApi } from "../../api/src/OpenApi/OpenApiImport.ts"
import { startGitHubEmulator } from "../../api/test/workerd/GitHubEmulator.ts"
import {
	startAlchemyDev,
	TEST_API_KEY as WORKER_API_KEY,
} from "../../api/test/workerd/WorkerdStack.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { catalogApiPreset } from "../src/pages/CatalogApiPreset.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const previewOpenApi = (input: JsonObject, fetchDocument: typeof fetch = fetch) =>
	Effect.runPromise(
		previewOpenApiToolset(input).pipe(
			Effect.provideService(OpenApiImporter, importOpenApi),
			Effect.provideService(OpenApiDocumentFetch, fetchDocument),
			Effect.provideService(CustomToolFaults, (tools) => Effect.succeed(tools.map(() => null))),
		),
	)

it.skipIf(!required && !chrome)(
	"previews and selects operations from a pasted YAML document",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					const preview = vi.fn(previewOpenApi)
					yield* Effect.promise(() =>
						withDashboard(
							apiFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const page = connectionControls(browser)
									await browser.send("Page.navigate", { url: origin + "/agents/new" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await page.click("Sign in")
									await page.click("Edit OpenAPI toolsets")
									await page.fill("#openapi-name", "inventory")
									await page.fill(
										"#openapi-json",
										"openapi: 3.1.0\npaths: &routes {}\ncopy: *routes",
									)
									await page.click("Preview operations")
									await page.text("Enter an OpenAPI document in JSON or YAML.")
									expect(preview).not.toHaveBeenCalled()
									await page.fill(
										"#openapi-json",
										`openapi: 3.1.0
info: { title: Inventory, version: "1" }
servers: [{ url: https://inventory.example.com }]
paths:
  /entries:
    get:
      operationId: listEntries
      responses:
        "200": { description: ok }
`,
									)
									await page.click("Preview operations")
									await page.text("GET /entries")
									await page.choose("openapi-policy-listEntries", "always_ask")
									await page.click("Use selected operations")
									await page.text("Review inventory")
									expect(preview).toHaveBeenCalledExactlyOnceWith(
										expect.objectContaining({
											document: expect.objectContaining({
												openapi: "3.1.0",
												paths: expect.objectContaining({ "/entries": expect.any(Object) }),
											}),
										}),
									)
								}),
							TEST_API_KEY,
							undefined,
							undefined,
							{ previewOpenApi: preview },
						),
					)
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"imports Stripe read tools from the catalog and checks the pasted key before the Vault write",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const vault = await owner.vaults.create({ display_name: "Payment API keys" })
							const accepted = "catalog-stripe-fixture"
							const linked = openApi("stripe")
							assert.ok(linked)
							const documentOperations = apiSetup("stripe")?.documentOperations
							assert.ok(documentOperations?.[0])
							const selectedOperation = documentOperations[0]
							const fetchDocument = vi.fn<typeof fetch>(async (url) => {
								expect(String(url)).toBe(linked.documentUrl)
								return Response.json({
									openapi: "3.1.0",
									info: { title: "Linked document", version: "1" },
									paths: {
										...Object.fromEntries(
											documentOperations.map((operationId, index) => [
												"/linked_" + index,
												{ get: { operationId } },
											]),
										),
										"/linked_inventory": { get: { operationId: "linkedInventory" } },
									},
								})
							})
							const network = vi.fn<typeof fetch>(async (input) => {
								const request = new Request(input)
								expect(request.url).toBe("https://api.stripe.com/v1/account")
								expect(request.redirect).toBe("manual")
								return request.headers.get("authorization") === "Bearer " + accepted
									? Response.json({ object: "account", id: "acct_fixture" })
									: Response.json({ error: { message: "Invalid API key." } }, { status: 401 })
							})
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const page = connectionControls(browser)
										await browser.send("Page.navigate", {
											url: origin + "/integrations?view=catalog&q=stripe",
										})
										await enterDashboardKey(browser, TEST_API_KEY)
										await page.click("Sign in")
										await page.click("Add Stripe as tools", "a")
										await page.text("New agent")
										await page.text("GET /v1/customers")
										await page.fill("#catalog-api-token", "wrong-catalog-fixture")
										await page.click("Check and save credential")
										await page.text("Invalid API key.")
										expect((await owner.vaults.credentials.list(vault.id)).data).toEqual([])
										await page.fill("#catalog-api-token", accepted)
										await page.click("Check and save credential")
										await page.text("Credential checked and saved for acct_fixture.")
										expect((await owner.agents.list()).data).toEqual([])
										await expect
											.poll(async () => (await owner.vaults.credentials.list(vault.id)).data)
											.toMatchObject([
												{
													auth: {
														scope: { match: "prefix", targets: ["https://api.stripe.com/"] },
														send: {
															type: "header",
															name: "Authorization",
															value: "Bearer {token}",
														},
													},
												},
											])
										expect(network).toHaveBeenCalledTimes(2)
										await page.choose("openapi-policy-list_customers", "always_ask")
										await page.click("Use selected operations")
										await page.text("Review stripe")
										expect(fetchDocument).not.toHaveBeenCalled()
										await browser.send("Page.navigate", { url: origin + "/agents/new?api=stripe" })
										await page.click("Use linked OpenAPI document")
										await page.text("GET /linked_0")
										await page.choose("openapi-policy-" + selectedOperation, "always_ask")
										await page.click("Use selected operations")
										await page.text("Review stripe")
										expect(fetchDocument).toHaveBeenCalledTimes(1)
									}),
								TEST_API_KEY,
								undefined,
								undefined,
								{
									checkCatalogCredential: (request) => checkCatalogCredential(request, network),
									previewOpenApi: (request) => {
										if (request["document_url"] !== undefined) {
											expect(request["include"]).toEqual({ operations: documentOperations })
										}
										return previewOpenApi(request, fetchDocument)
									},
								},
							)
						} finally {
							await owner.close()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"adds an Agent catalog operation after entering its declared settings",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					const preview = vi.fn(previewOpenApi)
					yield* Effect.promise(() =>
						withDashboard(
							apiFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const page = connectionControls(browser)
									await browser.send("Page.navigate", {
										url: origin + "/integrations?view=catalog&q=typesense",
									})
									await enterDashboardKey(browser, TEST_API_KEY)
									await page.click("Sign in")
									await page.click("Add Typesense as tools", "a")
									await page.choose("agent-catalog-app-action", "get_collection")
									await page.fill("#agent-catalog-setting-host", "cluster.a1.typesense.net")
									expect(preview).not.toHaveBeenCalled()
									await page.fill("#agent-catalog-setting-collection", "products")
									await page.click("Use catalog action")
									await page.text("GET /collections/products")
									await page.choose("openapi-policy-get_collection", "always_ask")
									await page.click("Use selected operations")
									await page.text("Review typesense")
									expect(preview).toHaveBeenCalledExactlyOnceWith(
										expect.objectContaining({
											document: expect.objectContaining({
												paths: expect.objectContaining({
													"/collections/products": expect.any(Object),
												}),
											}),
										}),
									)
								}),
							TEST_API_KEY,
							undefined,
							undefined,
							{ previewOpenApi: preview },
						),
					)
				}),
			),
		)
	},
)

const fixedQueryFixture = { view: "public", limit: 0, archived: false }

const linkedGitHubDocument = (fixed = false) =>
	Response.json({
		openapi: "3.1.0",
		info: { title: "Repository issues", version: "1" },
		"x-padding": "a".repeat(MAX_OPENAPI_DOCUMENT_BYTES),
		paths: {
			"/unselected": { get: { operationId: "unselected" } },
			"/repos/{owner}/{repo}/issues": {
				get: {
					operationId: "issues/list-for-repo",
					parameters: [
						...["owner", "repo"].map((name) => ({
							name,
							in: "path",
							required: true,
							schema: { type: "string" },
						})),
						...(fixed
							? Object.entries(fixedQueryFixture).map(([name, value]) => ({
									name,
									in: "query",
									required: true,
									schema: {
										type: typeof value,
										...(name === "view" ? { const: value } : { enum: [value] }),
									},
								}))
							: []),
					],
				},
			},
		},
	})

const linkedGitHubSwaggerDocument = (fixed = false) =>
	Response.json({
		swagger: "2.0",
		info: { title: "Repository issues", version: "1" },
		host: "api.github.com",
		schemes: ["https"],
		paths: {
			"/unselected": {
				get: { operationId: "unselected", responses: { "200": { description: "Unused" } } },
			},
			"/repos/{owner}/{repo}/issues": {
				get: {
					operationId: "issues/list-for-repo",
					parameters: [
						...["owner", "repo"].map((name) => ({
							name,
							in: "path",
							required: true,
							type: "string",
						})),
						...(fixed
							? Object.entries(fixedQueryFixture).map(([name, value]) => ({
									name,
									in: "query",
									required: true,
									type: typeof value,
									enum: [value],
								}))
							: []),
					],
					responses: { "200": { description: "Repository issues" } },
				},
			},
		},
	})

it.skipIf(!required && !chrome).for(["curated", "linked", "linked Swagger", "configured"] as const)(
	"adds a %s catalog app operation to a workflow using a matching Vault credential",
	{ timeout: 75_000, tags: ["acceptance"] },
	async (source) => {
		assert.ok(chrome)
		const configured = source === "configured"
		const linked = source === "linked" || source === "linked Swagger"
		const service = configured ? "typesense" : source === "curated" ? "stripe" : "github"
		const operation = configured
			? "get_collection"
			: source === "curated"
				? "get_customer"
				: "issues_list_for_repo"
		const settings: Record<string, string> = configured
			? { host: "cluster.a1.typesense.net", collection: "products" }
			: {}
		const sample = configured
			? {}
			: source === "curated"
				? { customer: "cus_fixture" }
				: { owner: "octocat", repo: "example" }
		const fields = Object.keys(sample)
		const catalog = openApi(service, {})
		const target = configured ? "https://cluster.a1.typesense.net/" : catalog?.baseUrl
		assert.ok(target)
		const linkedOperations = catalogApiPreset(service, { source: "linked" })?.operationIds.split(
			", ",
		)
		if (linked) {
			expect(linkedOperations).toContain(operation)
		}
		const fetchDocument = vi.fn<typeof fetch>(async (url) => {
			expect(String(url)).toBe(catalog?.documentUrl)
			return source === "linked Swagger"
				? linkedGitHubSwaggerDocument(true)
				: linkedGitHubDocument(true)
		})
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const vault = await client.vaults.create({ display_name: "Customer accounts" })
						const credential = await client.vaults.credentials.create(vault.id, {
							auth: {
								type: "static_secret",
								token: Redacted.make("catalog-workflow-fixture"),
								scope: { match: "prefix", targets: [target] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							},
						})
						const automation = await client.automations.create({
							name: "Look up a customer",
							start: "result",
							nodes: { result: { type: "end" } },
						})
						await withDashboard(
							apiFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { click, choose, fill, text } = connectionControls(browser)
									await browser.send("Page.navigate", {
										url: `${origin}/automations/${automation.id}`,
									})
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Edit workflow")
									await fill("#workflow-sample", JSON.stringify(sample))
									await click("Add step", "summary")
									await choose("workflow-step-kind", "openapi")
									await choose("workflow-step-position", "entry")
									await click("Browse apps")
									if (configured) {
										await fill("#workflow-openapi-add-app-search", "no-catalog-app-should-match")
										await text("No apps match your search.")
									}
									const search = configured
										? "GET   COLLECTION"
										: source === "linked"
											? operation
											: service
									const unrelated = configured ? "github" : "typesense"
									await fill("#workflow-openapi-add-app-search", search)
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
												const options = document.getElementById("workflow-openapi-add-app")?.options;
												if (!options) return false;
												const ids = Array.from(options, ({ value }) => value);
												return ids.includes(${JSON.stringify(service)}) && !ids.includes(${JSON.stringify(unrelated)});
											})()`),
										"the apps matching the catalog search",
									)
									await choose("workflow-openapi-add-app", service)
									expect(fetchDocument).not.toHaveBeenCalled()
									if (linked) {
										await click("Use linked OpenAPI document")
										await choose("workflow-openapi-add-operation", operation)
										await text("Fixed query values")
										await text("archived = false")
										expect(
											await browser.evaluate<typeof fixedQueryFixture>(
												'JSON.parse(document.querySelector("#workflow-openapi-add-arguments").value).query',
											),
										).toEqual(fixedQueryFixture)
										expect(
											await browser.evaluate<boolean>(
												'document.querySelector("#workflow-openapi-add-map-query-view") === null',
											),
										).toBe(true)
									} else {
										await choose("workflow-openapi-add-app-action", operation)
										if (configured) {
											await fill("#workflow-openapi-add-setting-host", "cluster.a1.typesense.net")
											await fill("#workflow-openapi-add-setting-collection", "products")
											await fill("#workflow-openapi-add-app-search", "Stripe")
											await until(
												() =>
													browser.evaluate<boolean>(`(() => {
														const app = document.getElementById("workflow-openapi-add-app");
														return app?.value === "typesense" &&
															Array.from(app.options).some(({ value }) => value === "stripe");
													})()`),
												"the selected app and the updated search results",
											)
										}
										await click("Use catalog action")
									}
									await click("Choose Vault credential")
									await choose("workflow-openapi-add-vault", vault.id)
									await choose("workflow-openapi-add-credential", credential.id)
									for (const field of fields) {
										await choose(`workflow-openapi-add-map-path-${field}`, `trigger.body.${field}`)
									}
									await click("Insert step")
									if (linked) {
										await fill(
											"#workflow-sample",
											JSON.stringify({ ...sample, owner: { name: "octocat" } }),
										)
										await click("Preview selected step")
										await text("The arguments do not fit this OpenAPI operation.")
										expect(
											await browser.evaluate<string>(
												'document.querySelector("#workflow-tool_1-map-path-owner")?.value',
											),
										).toBe("trigger.body.owner")
										await fill("#workflow-sample", JSON.stringify({ repo: sample.repo }))
										expect(
											await browser.evaluate<string>(
												'document.querySelector("#workflow-tool_1-map-path-owner")?.selectedOptions[0]?.textContent',
											),
										).toBe("trigger.body.owner · unavailable in sample")
										await choose("workflow-tool_1-map-path-owner", "")
										expect(
											await browser.evaluate<string>(
												'document.querySelector("#workflow-tool_1-arguments")?.value',
											),
										).not.toContain("trigger.body.owner")
										await fill("#workflow-sample", JSON.stringify(sample))
										await choose("workflow-tool_1-map-path-owner", "trigger.body.owner")
										const args = (view: string) =>
											JSON.stringify({
												path: { owner: "{{trigger.body.owner}}", repo: "{{trigger.body.repo}}" },
												query: { ...fixedQueryFixture, view },
											})
										await fill("#workflow-tool_1-arguments", args("private"))
										await click("Preview selected step")
										await text("The arguments do not fit this OpenAPI operation.")
										await fill("#workflow-tool_1-arguments", args("public"))
										await click("Preview selected step")
										await text("Would call OpenAPI operation")
										await text("view=public")
										expect(
											await browser.evaluate<Record<string, string>>(
												`(() => {
												const request = document.querySelector('pre[aria-label="Rendered HTTP request"]')
												const target = request.textContent.split(String.fromCharCode(10))[0].slice(4)
												return Object.fromEntries(new URL(target).searchParams)
											})()`,
											),
										).toEqual({ view: "public", limit: "0", archived: "false" })
									}
									await click("Test workflow")
									await text("Would call OpenAPI operation")
									await click("Save workflow")
									await expect
										.poll(() => client.automations.retrieve(automation.id))
										.toMatchObject({
											start: "tool_1",
											nodes: {
												tool_1: {
													type: "tool",
													target: {
														type: "openapi",
														operation: {
															name: operation,
															method: "get",
															...(configured
																? { path: "/collections/products", parameters: [] }
																: {}),
														},
													},
													vault_id: vault.id,
													credential_id: credential.id,
													...(configured
														? {}
														: {
																arguments: {
																	...(linked ? { query: fixedQueryFixture } : {}),
																	path: Object.fromEntries(
																		fields.map((field) => [field, `{{trigger.body.${field}}}`]),
																	),
																},
															}),
												},
											},
										})
									expect((await client.automations.runs.list(automation.id)).data).toEqual([])
									expect(fetchDocument).toHaveBeenCalledTimes(linked ? 1 : 0)
								}),
							TEST_API_KEY,
							undefined,
							undefined,
							{
								previewOpenApi: async (input) => {
									if (linked) {
										expect(input["document_url"]).toEqual(catalog?.documentUrl)
										expect(input["include"]).toEqual({ operations: linkedOperations })
									} else {
										expect(input["document"]).toEqual(
											actionDocument(service, settings, { action: operation }),
										)
									}
									const preview = await previewOpenApi(input, fetchDocument)
									if (linked) {
										expect(preview).toMatchObject({
											ok: true,
											toolset: { operations: [{ name: operation }] },
										})
									}
									return preview
								},
							},
						)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome).for(["curated", "linked"] as const)(
	"runs a %s GitHub catalog operation once through the selected Vault account",
	{ timeout: 420_000, tags: ["acceptance"] },
	async (source, { signal }) => {
		assert.ok(chrome)
		const linked = source === "linked"
		const method = linked ? "get" : "post"
		const operation = linked ? "issues_list_for_repo" : "create_issue"
		const result = linked ? "Read issues" : "Filed issue"
		const fetchDocument = vi.fn<typeof fetch>(async (url) => {
			expect(String(url)).toBe(openApi("github")?.documentUrl)
			return linkedGitHubDocument()
		})
		const requests: Array<{ method: string; target: string | null; auth: string | null }> = []
		const github = await startGitHubEmulator((request) => {
			requests.push({
				method: request.method,
				target: request.headers.get("x-fixture-provider-url"),
				auth: request.headers.get("authorization"),
			})
		})
		const base = "https://api.github.com"
		try {
			const worker = await startAlchemyDev(github.baseUrl, github.baseUrl, undefined, {
				waitForApply: true,
				fixture: {
					config: "apps/api/test/workerd/CatalogConnectionFixture.stack.ts",
					stack: "CatalogConnectionFixture",
					worker: "ApiWorker",
				},
				oauthProviderUrl: github.baseUrl,
				oauthProviderOrigin: base,
				signal,
			})
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: WORKER_API_KEY })
			try {
				const vault = await client.vaults.create({ display_name: "Repository accounts" })
				const account = await client.vaults.credentials.create(vault.id, {
					display_name: "Issue account",
					auth: {
						type: "static_secret",
						scope: { match: "prefix", targets: [base + github.repositoryPath + "/"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: Redacted.make(github.token),
					},
				})
				const automation = await client.automations.create({
					name: "Process repository issues",
					start: "result",
					nodes: { result: { type: "end", result } },
				})
				const input = { owner: github.owner, repo: github.name, summary: "Catalog issue" }
				await withDashboard(
					proxy,
					(dashboard) =>
						withChrome(chrome, async (browser) => {
							const { click, choose, fill, text } = connectionControls(browser)
							await browser.send("Page.navigate", {
								url: `${dashboard}/automations/${automation.id}`,
							})
							await enterDashboardKey(browser, WORKER_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await fill("#workflow-sample", JSON.stringify(input))
							await click("Add step", "summary")
							await choose("workflow-step-kind", "openapi")
							await choose("workflow-step-position", "entry")
							await click("Browse apps")
							await fill("#workflow-openapi-add-app-search", operation)
							await choose("workflow-openapi-add-app", "github")
							if (linked) {
								await click("Use linked OpenAPI document")
								await choose("workflow-openapi-add-operation", operation)
							} else {
								await choose("workflow-openapi-add-app-action", operation)
								await click("Use catalog action")
							}
							await click("Choose Vault credential")
							await choose("workflow-openapi-add-vault", vault.id)
							await choose("workflow-openapi-add-credential", account.id)
							await choose("workflow-openapi-add-map-path-owner", "trigger.body.owner")
							await choose("workflow-openapi-add-map-path-repo", "trigger.body.repo")
							if (!linked) {
								await choose("workflow-openapi-add-map-body-title", "trigger.body.summary")
							}
							await click("Insert step")
							await click("Test workflow")
							await text("Would call OpenAPI operation")
							expect(requests).toEqual([])
							await click("Save workflow")
							await expect
								.poll(() => client.automations.retrieve(automation.id), { timeout: 20_000 })
								.toMatchObject({
									start: "tool_1",
									nodes: {
										tool_1: {
											type: "tool",
											target: {
												type: "openapi",
												operation: { method, name: operation },
											},
											vault_id: vault.id,
											credential_id: account.id,
											arguments: {
												path: { owner: "{{trigger.body.owner}}", repo: "{{trigger.body.repo}}" },
												...(linked ? {} : { body: { title: "{{trigger.body.summary}}" } }),
											},
										},
									},
								})
						}),
					WORKER_API_KEY,
					worker.baseUrl,
					undefined,
					{ previewOpenApi: (request) => previewOpenApi(request, fetchDocument) },
				)
				expect(fetchDocument).toHaveBeenCalledTimes(linked ? 1 : 0)
				expect(requests).toEqual([])
				expect(await github.issues()).toEqual([])
				if (linked) {
					await github.openIssue(input.summary)
				}
				const fire = () =>
					client.automations.runWithInput(
						automation.id,
						{ input },
						{ idempotencyKey: "catalog-github-issue" },
					)
				const first = await fire()
				expect((await fire()).id).toBe(first.id)
				const readRun = () => client.automationRuns.retrieve(first.id)
				await expect.poll(readRun, { timeout: 30_000 }).toMatchObject({
					status: "succeeded",
					session_id: null,
					result,
					steps: [{ node: "tool_1", exit: "out" }, { node: "result" }],
				})
				expect(await client.automationRuns.stepOutput(first.id, 1)).toMatchObject({
					output: { body: linked ? [{ title: input.summary }] : { title: input.summary } },
				})
				const completed = await readRun()
				expect(
					completed.steps?.map(({ input_tokens, output_tokens }) => [input_tokens, output_tokens]),
				).toEqual([
					[undefined, undefined],
					[undefined, undefined],
				])
				expect(JSON.stringify(completed)).not.toContain(github.token)
				await client.vaults.credentials.archive(account.id, { vault_id: vault.id })
				const refused = await client.automations.runWithInput(automation.id, { input })
				await expect
					.poll(() => client.automationRuns.retrieve(refused.id), { timeout: 30_000 })
					.toMatchObject({
						status: "failed",
						steps: [
							{ node: "tool_1", exit: "error", error: { type: "tool_credential_unavailable" } },
						],
					})
				expect(requests).toEqual([
					{
						method: method.toUpperCase(),
						target: base + github.repositoryPath + "/issues",
						auth: `Bearer ${github.token}`,
					},
				])
				expect((await github.issues()).map(({ title }) => title)).toEqual([input.summary])
			} finally {
				try {
					await client.close()
				} finally {
					await worker.stop()
				}
			}
		} finally {
			await github.close()
		}
	},
)
