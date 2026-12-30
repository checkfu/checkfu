import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"
import { Effect } from "effect"
import type { JsonObject } from "effect/Schema"
import { expect, it } from "vitest"
import { ProviderCredentialRegistry } from "../../api/src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentialTestStore } from "../../api/test/helpers/ProviderCredentialTestStore.ts"
import { previewOpenApiToolset } from "../../api/src/Http/OpenApiTools.ts"
import { CustomToolFaults, OpenApiImporter } from "../../api/src/Http/ToolSchemas.ts"
import { importOpenApi } from "../../api/src/OpenApi/OpenApiImport.ts"
import { openApiEachPreviewGraph } from "../../api/test/helpers/OpenApiPreviewGraph.ts"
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
	"maps an HTTP request from samples and sends live input only on a run",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const requests: Array<{ url: string; body: string | undefined }> = []
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(WorkflowHttpInTest, {
						send: ({ request: { url, body } }) =>
							Effect.sync(() => {
								requests.push({ url, body })
								return { output: { status: 200, body: null } }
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
						const { id } = await client.automations.create({
							name: "Review a destination",
							start: "request",
							nodes: {
								request: {
									type: "http",
									method: "POST",
									url: "https://example.com/original",
									headers: { "x-order": "{{trigger.body.reference}}" },
									then: { out: null, error: null },
								},
							},
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, fill, text, saveWorkflow } = connectionControls(browser)
								await browser.send("Page.navigate", { url: `${origin}/automations/${id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await fill(
									"#workflow-sample",
									JSON.stringify({
										destination: "http://example.com",
										order: { id: 42, paid: false },
									}),
								)
								await choose("workflow-request-url-sample", "trigger.body.destination")
								await choose("workflow-request-body-sample", "trigger.body.order")
								await click("Preview selected step")
								await text("Use a public HTTPS URL without embedded credentials.")
								await fill(
									"#workflow-sample",
									JSON.stringify({
										destination: "https://example.com",
										reference: "line one\nline two",
									}),
								)
								await click("Preview selected step")
								await text("A rendered request header is invalid.")
								await text("Not in the sample, so these stay empty:")
								await text("request — {{trigger.body.order}}")
								await fill(
									"#workflow-sample",
									JSON.stringify({
										destination: "https://example.com",
										order: { id: 43, paid: true },
										reference: "A-43",
									}),
								)
								await click("Preview selected step")
								await text("Would send HTTP request")
								await text("POST https://example.com/")
								await text("x-order")
								await text('{"id":43,"paid":true}')
								await saveWorkflow()
								expect(await client.automations.retrieve(id)).toMatchObject({
									nodes: {
										request: {
											url: "{{trigger.body.destination}}",
											body: "{{trigger.body.order}}",
										},
									},
								})
							}),
						)
						expect((await client.automations.runs.list(id)).data).toEqual([])
						expect(requests).toEqual([])
						const input = {
							destination: "https://example.com/live",
							order: { id: 44, paid: false, lines: ["pencil", "notebook"] },
						}
						const run = await client.automations.runWithInput(id, { input })
						await expect
							.poll(() => client.automationRuns.retrieve(run.id))
							.toMatchObject({
								session_id: null,
								steps: [{ node: "request", exit: "out" }],
							})
						expect(requests).toHaveLength(1)
						const sent = requests[0]
						assert.ok(sent?.body !== undefined)
						expect(sent.url).toBe(input.destination)
						expect(JSON.parse(sent.body)).toEqual(input.order)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"keeps a delayed step Preview on the step that requested it",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const releasePreview = Promise.withResolvers<void>()
		let previewRequests = 0
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				const dashboardFetch: typeof fetch = async (input, init) => {
					const request = new Request(input, init)
					if (
						request.method !== "POST" ||
						new URL(request.url).pathname !== "/v1/automations/test"
					) {
						return apiFetch(request)
					}
					previewRequests++
					const first = previewRequests === 1
					const response = await apiFetch(request)
					if (first) {
						await releasePreview.promise
					}
					return response
				}
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const { id } = await client.automations.create({
							name: "Review a delayed Preview",
							start: "request",
							nodes: {
								request: {
									type: "http",
									method: "GET",
									url: "https://example.com/preview",
									then: { out: "complete", error: "failed" },
								},
								complete: { type: "end", result: "Request complete" },
								failed: { type: "end", result: "Request failed" },
							},
						})
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, text } = connectionControls(browser)
								const result = `document.querySelector('[aria-label="Preview result"]')`
								const select = async (step: "request" | "complete") => {
									const card = `button[title="${step}"][aria-pressed]`
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
											const card = document.querySelector(${JSON.stringify(card)})
											if (!card) return false
											card.click()
											return true
										})()`),
										`selecting ${step}`,
									)
									await until(
										() =>
											browser.evaluate<boolean>(
												`document.querySelector(${JSON.stringify(card)})?.getAttribute("aria-pressed") === "true"`,
											),
										`${step} selected`,
									)
								}
								try {
									await browser.send("Page.navigate", { url: `${origin}/automations/${id}` })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Edit workflow")
									await select("request")
									await click("Preview selected step")
									await until(() => previewRequests === 1, "the first Preview request")
									await select("complete")
									releasePreview.resolve()
									await until(
										() =>
											browser.evaluate<boolean>(`[...document.querySelectorAll('button')].some(button =>
											button.textContent.trim() === 'Preview selected step' && !button.disabled
										)`),
										"the Preview response",
									)
									expect(await browser.evaluate<boolean>(`${result} === null`)).toBe(true)
									await select("request")
									await text("GET https://example.com/preview")
									await select("complete")
									expect(await browser.evaluate<boolean>(`${result} === null`)).toBe(true)
									await click("Test workflow")
									await until(
										() => browser.evaluate<boolean>(`${result} !== null`),
										"the workflow Preview",
									)
									await select("request")
									expect(await browser.evaluate<boolean>(`${result} !== null`)).toBe(true)
									expect(previewRequests).toBe(2)
								} finally {
									releasePreview.resolve()
								}
							}),
						)
						expect((await client.automations.runs.list(id)).data).toEqual([])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"previews individual HTTP requests in an iteration and still validates every item",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const requests: Array<string> = []
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(WorkflowHttpInTest, {
						send: ({ request }) =>
							Effect.sync(() => {
								requests.push(request.url)
								return { output: { status: 200, body: null } }
							}),
					}),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const { id } = await client.automations.create({
							name: "Publish two items",
							start: "publish",
							nodes: {
								publish: {
									type: "each",
									items: "{{trigger.body.items}}",
									do: {
										type: "http",
										method: "POST",
										url: "{{trigger.item.url}}",
										body: "{{trigger.item.content}}",
									},
									then: { out: null, error: null },
								},
							},
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, fill, text } = connectionControls(browser)
								await browser.send("Page.navigate", { url: `${origin}/automations/${id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								const sample = (secondUrl: string) =>
									JSON.stringify({
										items: [
											{ url: "https://example.com/first", content: "first payload" },
											{ url: secondUrl, content: "second payload" },
										],
									})
								await fill("#workflow-sample", sample("https://example.com/second"))
								await click("Preview selected step")
								await text("Item 1 of 2")
								await text("first payload")
								await click("Next item")
								await text("Item 2 of 2")
								await text("second payload")
								await click("Previous item")
								await text("Item 1 of 2")
								await fill("#workflow-sample", sample("http://example.com/second"))
								await click("Preview selected step")
								await text("Item 2: Use a public HTTPS URL without embedded credentials.")
							}),
						)
						expect(requests).toEqual([])
						expect((await client.automations.runs.list(id)).data).toEqual([])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"maps an HTTP request from each item and checks the whole batch without sending it",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const received: Array<{ url: string; body: string | undefined }> = []
		const delivery = (scheme = "https") => ({
			"order.list": [
				{ "send/to": "https://example.com/first", "order.data": { id: 11, paid: false } },
				{ "send/to": `${scheme}://example.com/second`, "order.data": { id: 12, paid: true } },
			],
		})
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(WorkflowHttpInTest, {
						send: ({ request: { url, body } }) =>
							Effect.sync(() => {
								received.push({ url, body })
								return { output: { status: 200, body: null } }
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
						const { id } = await client.automations.create({
							name: "Deliver an order batch",
							start: "batch",
							nodes: {
								batch: {
									type: "each",
									items: "{{trigger.body.items}}",
									concurrency: 1,
									do: { type: "http", method: "POST", url: "https://example.com" },
									then: { out: "done", error: null },
								},
								done: { type: "end", result: "Orders delivered" },
							},
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, fill, text, saveWorkflow } = connectionControls(browser)
								await browser.send("Page.navigate", { url: `${origin}/automations/${id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await fill("#workflow-sample", JSON.stringify(delivery("http")))
								await choose("workflow-batch-list-sample", "trigger#/body/order.list")
								await choose("workflow-batch-action-url-sample", "trigger#/item/send~1to")
								await choose("workflow-batch-action-body-sample", "trigger#/item/order.data")
								await click("Preview selected step")
								await text("Item 2: Use a public HTTPS URL without embedded credentials.")
								await fill("#workflow-sample", JSON.stringify(delivery()))
								await click("Preview selected step")
								await text("Would run an action for each item")
								await saveWorkflow()
								expect(await client.automations.retrieve(id)).toMatchObject({
									nodes: {
										batch: {
											items: "{{trigger#/body/order.list}}",
											do: {
												url: "{{trigger#/item/send~1to}}",
												body: "{{trigger#/item/order.data}}",
											},
										},
									},
								})
							}),
						)
						expect(received).toEqual([])
						expect((await client.automations.runs.list(id)).data).toEqual([])
						const input = {
							"order.list": [
								{
									"send/to": "https://example.com/latest",
									"order.data": { id: 13, labels: ["paid"] },
								},
								{ "send/to": "https://example.com/next", "order.data": { id: 14, labels: [] } },
							],
						}
						const run = await client.automations.runWithInput(id, { input })
						await expect
							.poll(() => client.automationRuns.retrieve(run.id))
							.toMatchObject({
								status: "succeeded",
								session_id: null,
								result: "Orders delivered",
							})
						expect(received).toEqual(
							input["order.list"].map((entry) => ({
								url: entry["send/to"],
								body: JSON.stringify(entry["order.data"]),
							})),
						)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"maps For each inputs visually and identifies an invalid item without starting a run",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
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
						const base = "https://orders.example.com"
						const vault = await client.vaults.create({ display_name: "Order accounts" })
						const credential = await client.vaults.credentials.create(vault.id, {
							auth: {
								type: "static_secret",
								scope: { match: "prefix", targets: [base] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: secret("order-fixture-key"),
							},
						})
						const { id } = await client.automations.create({
							name: "Update matching orders",
							...openApiEachPreviewGraph(base, vault.id, credential.id),
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, fill, text, saveWorkflow } = connectionControls(browser)
								await browser.send("Page.navigate", { url: `${origin}/automations/${id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await until(
									() =>
										browser.evaluate<boolean>(
											`Array.from(document.querySelectorAll('#workflow-update-action-credential option:not([disabled])')).some(option => option.value === ${JSON.stringify(credential.id)})`,
										),
									"an active credential for the named OpenAPI connection",
								)
								await fill(
									"#workflow-sample",
									JSON.stringify({ "order.list": [{ "issue/id": 42 }, { "issue/id": {} }] }),
								)
								await choose("workflow-update-list-sample", "trigger#/body/order.list")
								await choose("workflow-update-action-map-path-id", "trigger#/item/issue~1id")
								await click("Preview selected step")
								await text("Item 2: The arguments do not fit this OpenAPI operation.")
								await fill(
									"#workflow-sample",
									JSON.stringify({ "order.list": [{ "issue/id": 42 }, { "issue/id": 43 }] }),
								)
								await click("Preview selected step")
								await text("Would run an action for each item")
								const toolArguments = () =>
									browser.evaluate<string>(
										`document.querySelector('[aria-label="Resolved tool arguments"]')?.textContent`,
									)
								await text("Item 1 of 2")
								expect(JSON.parse(await toolArguments())).toEqual({ path: { id: 42 } })
								await click("Next item")
								await text("Item 2 of 2")
								expect(JSON.parse(await toolArguments())).toEqual({ path: { id: 43 } })
								expect(
									await browser.evaluate<string>(
										`document.querySelector('[aria-label="Rendered HTTP request"]')?.textContent`,
									),
								).toContain("POST " + base + "/issues/43")
								await click("Previous item")
								await text("Item 1 of 2")
								expect(JSON.parse(await toolArguments())).toEqual({ path: { id: 42 } })
								await saveWorkflow()
								expect(await client.automations.retrieve(id)).toMatchObject({
									nodes: {
										update: {
											items: "{{trigger#/body/order.list}}",
											do: {
												target: { type: "openapi", url: "connection:tracker" },
												arguments: { path: { id: "{{trigger#/item/issue~1id}}" } },
											},
										},
									},
								})
							}),
						)
						expect((await client.automations.runs.list(id)).data).toEqual([])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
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
											channel: { type: "string" },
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
								token: secret("order-fixture-key"),
							},
						})
						await withDashboard(
							apiFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { click, choose, fill, text, saveWorkflow } = connectionControls(browser)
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
									await fill("#workflow-done-result", "Paid:")
									await choose("workflow-done-result-sample", "nodes.read.output.body.paid")
									await click("Preview selected step")
									await until(
										() =>
											browser.evaluate<boolean>(
												`document.querySelector('section[aria-label="Preview result"]')?.textContent.includes('Paid: false') === true`,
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
									const wrongTypes = [
										["id", "nodes.read.output.body.paid"],
										["paid", "nodes.read.output.body.id"],
										["labels", "nodes#/read/output/body/delivery.note"],
									]
									for (const [argument, path] of wrongTypes) {
										const selector = `#workflow-openapi-add-map-body-${argument} option[value="${path}"]`
										expect(
											await browser.evaluate<boolean>(
												`document.querySelector(${JSON.stringify(selector)}) === null`,
											),
										).toBe(true)
									}
									await choose(
										"workflow-openapi-add-map-body-labels",
										"nodes.read.output.body.labels",
									)
									await choose(
										"workflow-openapi-add-map-body-delivery.note",
										"nodes#/read/output/body/delivery.note",
									)
									expect(
										await browser.evaluate<boolean>(
											'document.querySelector("#workflow-openapi-add-value-body-id") instanceof HTMLInputElement',
										),
									).toBe(true)
									await fill("#workflow-openapi-add-value-body-id", "0")
									await choose("workflow-openapi-add-value-body-paid", "true")
									await choose("workflow-openapi-add-value-body-paid", "")
									expect(
										await browser.evaluate<string>(
											'document.querySelector("#workflow-openapi-add-arguments")?.value',
										),
									).not.toContain('"paid"')
									await choose("workflow-openapi-add-value-body-paid", "false")
									await fill("#workflow-openapi-add-value-body-channel", "ops")
									await click("Insert step")
									await click("Preview selected step")
									const resolved = await until(
										() =>
											browser.evaluate<string>(
												`document.querySelector('[aria-label="Resolved tool arguments"]')?.textContent`,
											),
										"the typed tool arguments",
									)
									expect(JSON.parse(resolved)).toEqual({
										body: { ...record, id: 0, paid: false, channel: "ops" },
									})
									await click("Add step", "summary")
									await choose("workflow-step-kind", "http")
									await choose("workflow-step-position", "route:tool_1:out")
									await click("Insert step")
									await fill("#workflow-http_1-url", `${base}/receipt`)
									await choose("workflow-http_1-method", "POST")
									await choose("workflow-http_1-body-sample", "nodes.read.output.body")
									await click("Preview selected step")
									await text("Would send HTTP request")
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
											const card = document.querySelector('button[title="read"][aria-pressed]');
											if (!card) return false;
											card.click(); return true;
										})()`),
										"the step producing the pinned list",
									)
									await click("Add step", "summary")
									await choose("workflow-step-kind", "each")
									await choose("workflow-step-position", "route:read:out")
									await choose("workflow-run-step-sample", "1")
									await choose("workflow-each-add-list-sample", "nodes.read.output.body.labels")
									await click("Cancel step")
									await saveWorkflow()
									expect(await client.automations.retrieve(automation.id)).toMatchObject({
										revision: 2,
										run_count: 1,
										nodes: {
											done: { type: "end", result: "Paid: {{nodes.read.output.body.paid}}" },
											http_1: { type: "http", body: "{{nodes.read.output.body}}" },
											tool_1: {
												type: "tool",
												arguments: {
													body: {
														id: 0,
														paid: false,
														channel: "ops",
														labels: "{{nodes.read.output.body.labels}}",
														"delivery.note": "{{nodes#/read/output/body/delivery.note}}",
													},
												},
											},
										},
									})
								}),
							TEST_API_KEY,
							"https://api.test",
							undefined,
							{ previewOpenApi },
						)
						expect(requests).toEqual([graph.nodes.read.url])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"maps a recorded nested branch output from a particular fork visit",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const deliveries: Array<string | undefined> = []
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer.pipe(
					Effect.provideService(WorkflowHttpInTest, {
						send: ({ request }) =>
							Effect.sync(() => {
								deliveries.push(request.body)
								return { output: { status: 200, body: null } }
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
						const map = {
							type: "transform",
							items: "{{trigger.body.items}}",
							operation: { type: "map", fields: { quantity: "{{trigger.item.quantity}}" } },
						} as const
						const definition = {
							name: "Compare a measured shipment",
							start: "base",
							nodes: {
								base: { ...map, then: { out: "outer", error: null } },
								outer: {
									type: "parallel",
									branches: {
										compare: { type: "inline", start: "inner" },
										outside: { type: "inline", start: "outside_map" },
									},
									then: { out: "repeat", error: null },
								},
								repeat: {
									type: "if",
									cases: [
										{
											when: { all: [{ value: "{{trigger.body.repeat}}", op: "equals", to: true }] },
											then: "outer",
										},
									],
									else: "done",
									repeat: { exit: "case_1", max_attempts: 2, exhausted: "done" },
								},
								outside_map: { ...map, then: { out: "outside_done", error: null } },
								outside_done: { type: "end" },
								inner: {
									type: "parallel",
									branches: {
										measure: { type: "inline", start: "measure" },
										reference: { type: "inline", start: "reference_map" },
									},
									then: { out: "inner_done", error: null },
								},
								reference_map: { ...map, then: { out: "reference_done", error: null } },
								reference_done: { type: "end" },
								measure: { ...map, then: { out: "notify", error: null } },
								notify: {
									type: "http",
									method: "POST",
									url: "https://example.com/measurements",
									then: { out: "notify_done", error: null },
								},
								notify_done: { type: "end" },
								inner_done: { type: "end" },
								done: { type: "end" },
							},
						} as const
						const automation = await client.automations.create(definition)
						const input = (quantity: number) => ({ items: [{ quantity }] })
						const first = await client.automations.runWithInput(automation.id, {
							input: { ...input(7), repeat: true },
						})
						const read = (branch_id?: string) =>
							client.automationRuns.retrieve(
								first.id,
								branch_id === undefined ? undefined : { branch_id },
							)
						await expect
							.poll(() => read(), { timeout: 20_000 })
							.toMatchObject({ status: "succeeded", session_id: null, automation_revision: 1 })
						const [firstCompare, secondCompare] = (await read()).steps
							.filter(({ node }) => node === "outer")
							.map(({ branch_runs }) => branch_runs?.["compare"])
						assert.ok(firstCompare)
						assert.ok(secondCompare)
						const firstMeasure = (await read(firstCompare)).branch_steps?.steps[0]?.branch_runs?.[
							"measure"
						]
						const secondMeasure = (await read(secondCompare)).branch_steps?.steps[0]?.branch_runs?.[
							"measure"
						]
						assert.ok(firstMeasure)
						assert.ok(secondMeasure)
						expect(firstMeasure).not.toBe(secondMeasure)
						const changed = await client.automations.update(automation.id, {
							start: definition.start,
							nodes: {
								...definition.nodes,
								inner: {
									...definition.nodes.inner,
									branches: {
										weigh: definition.nodes.inner.branches.measure,
										reference: definition.nodes.inner.branches.reference,
									},
								},
							},
						})
						expect(changed.revision).toBe(2)
						await client.automations.updateSample(automation.id, { revision: 0, run_id: first.id })
						const requestsBeforeBrowser = apiRequests.length
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, text, saveWorkflow } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await until(
									() =>
										browser.evaluate<boolean>(`(() => {
										const card = document.querySelector('button[title="notify"][aria-pressed]');
										if (!card) return false;
										card.click(); return true;
									})()`),
									"the HTTP step inside the nested branch",
								)
								await click("Load pinned input")
								await choose("workflow-run-step-sample", `${secondMeasure}/1`)
								expect(
									await browser.evaluate<Array<string>>(`Array.from(document.querySelectorAll(
									'#workflow-run-step-sample option[value]:not([value=""])'), ({textContent}) => textContent)`),
								).toEqual([
									"base",
									"measure (outer / compare › inner / measure)",
									"measure (outer / compare · visit 2 › inner / measure)",
								])
								await choose("workflow-notify-body-sample", "nodes.measure.output.0.quantity")
								await click("Preview selected step")
								await text("Would send HTTP request")
								expect(deliveries).toEqual([undefined, undefined])
								await saveWorkflow()
								expect(await client.automations.retrieve(automation.id)).toMatchObject({
									revision: changed.revision + 1,
									nodes: { notify: { body: "{{nodes.measure.output.0.quantity}}" } },
								})
							}),
						)
						const browserRequests = apiRequests
							.slice(requestsBeforeBrowser)
							.map(({ url }) => new URL(url))
						expect(
							browserRequests.some(
								({ pathname }) => pathname === `/v1/automations/${automation.id}/versions/1`,
							),
						).toBe(true)
						const branchRequests = browserRequests.filter((url) =>
							url.searchParams.has("branch_id"),
						)
						const runPath = `/v1/automation_runs/${first.id}`
						expect(
							[...new Set(branchRequests.map((url) => `${url.pathname}${url.search}`))].sort(),
						).toEqual(
							[
								`${runPath}?branch_id=${firstCompare}`,
								`${runPath}?branch_id=${secondCompare}`,
								`${runPath}?branch_id=${firstMeasure}`,
								`${runPath}?branch_id=${secondMeasure}`,
								`${runPath}/steps/1/output?branch_id=${secondMeasure}`,
							].sort(),
						)
						const second = await client.automations.runWithInput(automation.id, { input: input(9) })
						await expect
							.poll(() => client.automationRuns.retrieve(second.id), { timeout: 20_000 })
							.toMatchObject({
								status: "succeeded",
								session_id: null,
								automation_revision: changed.revision + 1,
							})
						expect(deliveries).toEqual([undefined, undefined, "9"])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"adds recorded output and delivery fields to Agent and Model prompts",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const store = yield* Effect.acquireRelease(
					Effect.sync(makeProviderCredentialTestStore),
					(store) => Effect.sync(store.close),
				)
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(ProviderCredentialRegistry, store.registry),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await client.agents.create({ name: "Reviewer", model: "gpt-4o-mini" })
						const environment = await client.environments.create({ name: "Review workspace" })
						const credential = await client.providerCredentials.create({
							provider: "openrouter",
							display_name: "Review models",
							key: secret("fixture-model-key"),
						})
						const saveKey = (provider: string) =>
							client.providerCredentials.create({
								provider,
								display_name: provider,
								key: secret("fixture-model-key"),
							})
						const direct = await saveKey("openai")
						const indexed = await saveKey("fireworks-ai")
						await saveKey("anthropic")
						await saveKey("typesafe")
						const modelId = "fireworks-ai/accounts/fireworks/models/llama-v3p1-8b-instruct"
						const prepare = {
							type: "transform",
							items: "{{trigger.body.items}}",
							operation: { type: "map", fields: { quantity: "{{trigger.item.quantity}}" } },
							then: { out: "done", error: null },
						} as const
						const automation = await client.automations.create({
							name: "Review an order",
							start: "prepare",
							nodes: { prepare, done: { type: "end" } },
						})
						const first = await client.automations.runWithInput(automation.id, {
							input: { items: [{ quantity: 42 }], reference: "A-42" },
						})
						await expect
							.poll(() => client.automationRuns.retrieve(first.id))
							.toMatchObject({
								status: "succeeded",
								steps: [{ node: "prepare", output: [{ quantity: 42 }] }, { node: "done" }],
							})
						await client.automations.update(automation.id, {
							start: "prepare",
							nodes: {
								prepare: { ...prepare, then: { out: "summarize", error: null } },
								summarize: {
									type: "model",
									model: "openai/gpt-4o-mini",
									provider_credential_id: credential.id,
									prompt: "Summarize:",
									then: { out: "review", error: null },
								},
								review: {
									type: "agent",
									agent: { type: "agent", id: agent.id, version: agent.version },
									environment_id: environment.id,
									prompt: "Review:",
								},
							},
						})
						const previewPrompt = (prefix: string, sample: string) =>
							client.automations.test({
								start: "prepare",
								nodes: {
									prepare: { ...prepare, then: { out: "summarize", error: null } },
									summarize: {
										type: "model",
										model: "openai/gpt-4o-mini",
										provider_credential_id: credential.id,
										prompt: "{{trigger.body.prefix}}{{nodes.prepare.output}}",
										then: { out: null, error: null },
									},
								},
								trigger: { body: { prefix } },
								step: { node: "summarize", samples: { prepare: { output: sample } } },
							})
						const halfPrompt = "é".repeat(16_384)
						expect(await previewPrompt(halfPrompt, halfPrompt)).toMatchObject({
							verdict: "waiting",
							model_prompt: halfPrompt + halfPrompt,
							error: null,
						})
						for (const sample of ["", "é".repeat(16_385)]) {
							const prefix = sample === "" ? "" : halfPrompt
							const invalid = await previewPrompt(prefix, sample)
							expect(invalid).toMatchObject({
								verdict: "failed",
								steps: [{ type: "model", exit: "error" }],
								error: { type: "workflow_model_input_invalid" },
							})
							expect(invalid.model_prompt).toBeUndefined()
						}
						await client.automations.updateSample(automation.id, { revision: 0, run_id: first.id })
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, fill, choose, text, saveWorkflow } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await click("Load pinned input")
								const selectStep = (title: string) =>
									until(
										() =>
											browser.evaluate<boolean>(`(() => {
												const card = document.querySelector('button[title="${title}"][aria-pressed]');
												if (!card) return false;
												card.click(); return true;
											})()`),
										`selecting the ${title} step`,
									)
								await selectStep("summarize")
								const selector = "#workflow-summarize-credential"
								const options = () =>
									browser.evaluate<Array<string>>(
										`Array.from(document.querySelectorAll('${selector} option'), option=>option.value).filter(Boolean).sort()`,
									)
								await expect.poll(options).toEqual([credential.id, direct.id, indexed.id].sort())
								await choose("workflow-summarize-credential", indexed.id)
								await fill("#workflow-summarize-model", modelId)
								await choose("workflow-run-step-sample", "1")
								await choose("workflow-summarize-prompt-sample", "nodes.prepare.output.0.quantity")
								await choose("workflow-summarize-prompt-sample", "trigger.body.reference")
								await click("Preview selected step")
								await text("Would call model")
								await text("Summarize: 42 A-42")
								await selectStep("review")
								await choose("workflow-review-prompt-sample", "nodes.prepare.output.0.quantity")
								await click("Preview selected step")
								await text("Would start agent")
								await text("Review: 42")
								await saveWorkflow()
								expect(await client.automations.retrieve(automation.id)).toMatchObject({
									nodes: {
										summarize: {
											model: modelId,
											provider_credential_id: indexed.id,
											prompt:
												"Summarize: {{nodes.prepare.output.0.quantity}} {{trigger.body.reference}}",
										},
										review: { prompt: "Review: {{nodes.prepare.output.0.quantity}}" },
									},
								})
								await click("Edit workflow")
								await selectStep("summarize")
								await expect.poll(options).toEqual([credential.id, direct.id, indexed.id].sort())
								expect(await browser.evaluate(`document.querySelector('${selector}').value`)).toBe(
									indexed.id,
								)
								expect(
									await browser.evaluate(
										"document.querySelector('#workflow-summarize-model').value",
									),
								).toBe(modelId)
							}),
						)
						expect((await client.automations.runs.list(automation.id)).data).toMatchObject([
							{ id: first.id, session_id: null },
						])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
