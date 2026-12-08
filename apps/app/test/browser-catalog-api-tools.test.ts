import assert from "node:assert/strict"
import { actionDocument, openApi } from "@checkfu/integrations/api"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { JsonObject } from "effect/Schema"
import { expect, it, vi } from "vitest"
import { checkCatalogCredential } from "../../api/src/Connection/CatalogCredential.ts"
import { previewOpenApiToolset } from "../../api/src/Http/OpenApiTools.ts"
import { CustomToolFaults, OpenApiImporter } from "../../api/src/Http/ToolSchemas.ts"
import { importOpenApi } from "../../api/src/OpenApi/OpenApiImport.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const previewOpenApi = (input: JsonObject) =>
	Effect.runPromise(
		previewOpenApiToolset(input).pipe(
			Effect.provideService(OpenApiImporter, importOpenApi),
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
									}),
								TEST_API_KEY,
								undefined,
								undefined,
								{
									checkCatalogCredential: (request) => checkCatalogCredential(request, network),
									previewOpenApi,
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
	"adds a catalog app operation to a workflow using a matching Vault credential",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const stripe = openApi("stripe", {})
		assert.ok(stripe?.baseUrl)
		const target = stripe.baseUrl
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
									await fill("#workflow-sample", '{"customer":"cus_fixture"}')
									await click("Add step", "summary")
									await choose("workflow-step-kind", "openapi")
									await choose("workflow-step-position", "entry")
									await click("Browse apps")
									await choose("workflow-openapi-add-app", "stripe")
									await choose("workflow-openapi-add-operation", "get_customer")
									await click("Choose Vault credential")
									await choose("workflow-openapi-add-vault", vault.id)
									await choose("workflow-openapi-add-credential", credential.id)
									await choose("workflow-openapi-add-map-path-customer", "trigger.body.customer")
									await click("Insert step")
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
														operation: { name: "get_customer", method: "get" },
													},
													vault_id: vault.id,
													credential_id: credential.id,
													arguments: { path: { customer: "{{trigger.body.customer}}" } },
												},
											},
										})
									expect((await client.automations.runs.list(automation.id)).data).toEqual([])
								}),
							TEST_API_KEY,
							undefined,
							undefined,
							{
								previewOpenApi: (input) => {
									expect(input["document"]).toEqual(actionDocument("stripe"))
									return previewOpenApi(input)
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
