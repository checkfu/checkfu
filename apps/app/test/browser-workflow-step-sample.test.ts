import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { Effect, Redacted } from "effect"
import type { JsonObject } from "effect/Schema"
import { expect, it } from "vitest"
import { previewOpenApiToolset } from "../../api/src/Http/OpenApiTools.ts"
import { CustomToolFaults, OpenApiImporter } from "../../api/src/Http/ToolSchemas.ts"
import { importOpenApi } from "../../api/src/OpenApi/OpenApiImport.ts"
import {
	makeTestServer,
	TEST_API_KEY,
	WorkflowHttpInTest,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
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
	"maps and previews typed output from a pinned run",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const record = { id: 42, paid: false, labels: ["audit"], "delivery.note": "Handle with care" }
		const base = "https://orders.example.com"
		const document = {
			openapi: "3.0.3",
			info: { title: "Orders", version: "1" },
			servers: [{ url: base }],
			paths: {
				"/review": {
					post: {
						operationId: "reviewOrder",
						requestBody: {
							required: true,
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											id: { type: "integer" },
											paid: { type: "boolean" },
											labels: { type: "array", items: { type: "string" } },
											"delivery.note": { type: "string" },
										},
									},
								},
							},
						},
						responses: { 200: { description: "Recorded" } },
					},
				},
			},
		}
		const requests: Array<string> = []
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(WorkflowHttpInTest, {
						send: ({ request }) =>
							Effect.sync(() => {
								requests.push(request.url)
								return { output: { status: 200, body: record } }
							}),
					}),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const graph = {
							start: "read",
							nodes: {
								read: {
									type: "http",
									method: "GET",
									url: `${base}/order/42`,
									then: { out: "done", error: null },
								},
								done: {
									type: "end",
									result: "Order {{nodes.read.output.body.id}} is {{nodes.read.output.body.paid}}",
								},
							},
						} as const
						const automation = await client.automations.create({
							name: "Read an order",
							...graph,
						})
						const original = await client.automations.runWithInput(automation.id, {
							input: { id: 42 },
						})
						await expect
							.poll(() => client.automationRuns.retrieve(original.id), { timeout: 15_000 })
							.toMatchObject({
								status: "succeeded",
								session_id: null,
								result: "Order 42 is false",
							})
						await client.automations.updateSample(automation.id, {
							revision: 0,
							run_id: original.id,
						})
						const vault = await client.vaults.create({ display_name: "Order accounts" })
						const credential = await client.vaults.credentials.create(vault.id, {
							display_name: "Order reviewer",
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: [`${base}/review`] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: Redacted.make("order-fixture-key"),
							},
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
									await click("Load pinned input")
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
											const card = document.querySelector('button[title="read"][aria-pressed]');
											if (!card) return false;
											card.click(); return true;
										})()`),
										"the source step before inserting a transform",
									)
									await click("Add step", "summary")
									await choose("workflow-step-kind", "transform")
									await choose("workflow-step-position", "route:read:out")
									await choose("workflow-run-step-sample", "1")
									await choose("workflow-transform-add-list", "nodes.read.output.body.labels")
									await click("Cancel step")
									await click("Add step", "summary")
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
									const card = document.querySelector('button[title="done"][aria-pressed]');
									if (card) { card.click(); return true; }
									[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Show map')?.click();
									return false;
								})()`),
										"the result step",
									)
									await choose("workflow-run-step-sample", "1")
									const samples = await until(
										() =>
											browser.evaluate<string>(
												`(() => { const field = document.querySelector('textarea[id$="workflow-step-samples"]'); return field?.value?.includes('"read"') ? field.value : undefined; })()`,
											),
										"the typed output sample",
									)
									expect(JSON.parse(samples)).toEqual({
										read: { output: { status: 200, body: record } },
									})
									await click("Preview selected step")
									await until(
										() =>
											browser.evaluate<boolean>(
												`document.querySelector('section[aria-label="Preview result"]')?.textContent.includes('Order 42 is false') === true`,
											),
										"the result from the captured value",
									)
									await text("No model calls")
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
												const card = document.querySelector('button[title="read"][aria-pressed]');
												if (!card) return false;
												card.click();
												return true;
											})()`),
										"the source step",
									)
									await click("Add step", "summary")
									await choose("workflow-step-kind", "transform")
									await choose("workflow-step-position", "route:read:out")
									await choose("workflow-transform-add-list", "nodes.read.output.body.labels")
									await choose("workflow-step-kind", "openapi")
									await choose("workflow-step-position", "route:read:out")
									await click("Import an OpenAPI document", "summary")
									await fill("#workflow-openapi-add-json", JSON.stringify(document))
									await click("List operations")
									await choose("workflow-openapi-add-operation", "reviewOrder")
									await click("Choose Vault credential")
									await choose("workflow-openapi-add-vault", vault.id)
									await choose("workflow-openapi-add-credential", credential.id)
									await choose("workflow-openapi-add-map-body-id", "nodes.read.output.body.id")
									await choose("workflow-openapi-add-map-body-paid", "nodes.read.output.body.paid")
									await choose(
										"workflow-openapi-add-map-body-labels",
										"nodes.read.output.body.labels",
									)
									await choose(
										"workflow-openapi-add-map-body-delivery.note",
										"nodes#/read/output/body/delivery.note",
									)
									await click("Insert step")
									await click("Preview selected step")
									const resolved = await until(
										() =>
											browser.evaluate<string>(
												`document.querySelector('[aria-label="Resolved tool arguments"]')?.textContent`,
											),
										"the typed tool arguments",
									)
									expect(JSON.parse(resolved)).toEqual({ body: record })
									await click("Save workflow")
								}),
							TEST_API_KEY,
							"https://api.test",
							undefined,
							{ previewOpenApi },
						)
						await expect
							.poll(() => client.automations.retrieve(automation.id))
							.toMatchObject({
								revision: 2,
								run_count: 1,
								nodes: {
									tool_1: {
										type: "tool",
										arguments: {
											body: {
												id: "{{nodes.read.output.body.id}}",
												paid: "{{nodes.read.output.body.paid}}",
												labels: "{{nodes.read.output.body.labels}}",
												"delivery.note": "{{nodes#/read/output/body/delivery.note}}",
											},
										},
									},
								},
							})
						expect(requests).toEqual([graph.nodes.read.url])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
