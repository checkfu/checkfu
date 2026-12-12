import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { Checkfu } from "@checkfu/sdk"
import { Effect, Redacted } from "effect"
import { expect, it } from "vitest"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import {
	makeTestServer,
	TEST_API_KEY as IN_PROCESS_KEY,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const url = "https://inventory.example.com/entries/{{trigger.index}}/{{trigger.item.name}}"

it.skipIf(!required && !chrome)(
	"authors a For each step and preserves ordered results, the item limit and the error path",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const requested: Array<string> = []
		const token = `inventory-${crypto.randomUUID()}`
		const completed: Array<string> = []
		const held = new Map<string, () => void>()
		let active = 0
		let peak = 0
		const upstream = createServer((request, response) => {
			const target = request.headers["x-fixture-provider-url"]
			if (typeof target !== "string") {
				response.writeHead(404).end()
				return
			}
			if (request.headers.authorization !== `Bearer ${token}` || request.method !== "GET") {
				response.writeHead(401).end()
				return
			}
			const name = new URL(target).pathname.split("/").at(-1) ?? ""
			requested.push(target)
			active += 1
			peak = Math.max(peak, active)
			const finish = () => {
				active -= 1
				completed.push(name)
				response.writeHead(name === "rejected" ? 422 : 200, { "content-type": "application/json" })
				response.end(JSON.stringify({ name }))
			}
			if (name !== "first" && name !== "second") {
				finish()
				return
			}
			held.set(name, finish)
			if (held.size === 2) {
				held.get("second")?.()
				held.get("first")?.()
				held.clear()
			}
		})
		upstream.listen(0, "127.0.0.1")
		await once(upstream, "listening")
		const address = upstream.address()
		assert.ok(address !== null && typeof address !== "string")
		const origin = `http://127.0.0.1:${address.port}`
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(origin, origin, undefined, {
				oauthProviderUrl: origin,
				signal,
				fixture: {
					config: "apps/api/test/workerd/WorkflowToolFixture.stack.ts",
					stack: "WorkflowToolFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { baseUrl } = worker
			const sdk = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: baseUrl,
				apiKey: TEST_API_KEY,
			})
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(baseUrl + pathname + search, request))
			}
			try {
				const agent = await sdk.agents.create({ name: "Inventory assistant", model: "gpt-4o-mini" })
				const environment = await sdk.environments.create({ name: "Inventory desk" })
				const vault = await sdk.vaults.create({ display_name: "Inventory accounts" })
				const credential = await sdk.vaults.credentials.create(vault.id, {
					display_name: "Inventory reader",
					auth: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://inventory.example.com/entries"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: Redacted.make(token),
					},
				})
				const request = {
					type: "http",
					method: "GET",
					url,
					credential: { vault_id: vault.id, credential_id: credential.id },
				} as const
				const automation = await sdk.automations.create({
					name: "Collect inventory results",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [userMessage("Collect the inventory results.")],
					start: "route",
					nodes: {
						route: {
							type: "if",
							cases: [
								{
									when: { all: [{ value: "{{trigger.body.skip}}", op: "equals", to: true }] },
									then: "review",
								},
							],
							else: "done",
						},
						done: { type: "end", result: "Collected" },
						review: { type: "end", result: "Review the inventory items" },
					},
				})
				const read = () => sdk.automations.retrieve(automation.id)
				const items = [{ name: "first" }, { name: "second" }]
				const result = "{{nodes.each_1.output.0.body.name}}, {{nodes.each_1.output.1.body.name}}"
				await withDashboard(
					proxy,
					(dashboard) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const { click, choose, fill, text } = connectionControls(browser)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: true,
							})
							await send("Page.navigate", { url: `${dashboard}/automations/${automation.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await click("Add step", "summary")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('#workflow-step-kind option[value="each"]')?.textContent === 'For each'`,
									),
								"For each in the add-step menu",
								3500,
							)
							await choose("workflow-step-kind", "each")
							await choose("workflow-step-position", "route:route:else")
							const insertDisabled = () =>
								evaluate<boolean>(`[...document.querySelectorAll('button')].some(button =>
									button.textContent.trim() === 'Insert step' && button.disabled)`)
							await fill("#workflow-each-add-items", "items")
							await text("Enter a single list reference")
							expect(await insertDisabled()).toBe(true)
							await fill("#workflow-each-add-items", "{{trigger.body.items}}")
							await fill("#workflow-each-add-limit", "2")
							await fill("#workflow-each-add-concurrency", "9")
							await text("Use a whole number from 1 to 8.")
							expect(await insertDisabled()).toBe(true)
							await fill("#workflow-each-add-concurrency", "2")
							await choose("workflow-each-add-action", "http")
							await fill("#workflow-each-add-action-url", url)
							await click("Choose Vault credential")
							await choose("workflow-each-add-action-vault", vault.id)
							await choose("workflow-each-add-action-credential", credential.id)
							expect(
								await evaluate<boolean>(
									`document.getElementById('workflow-each-add-action-url').getBoundingClientRect().right <= innerWidth`,
								),
							).toBe(true)
							await click("Insert step")
							await choose("workflow-each_1-error", "review")
							await until(
								() =>
									evaluate<boolean>(`(() => {
						const node = document.querySelector('[aria-label="Workflow map"] button[title="done"]');
						if (!node) return false;
						if (node.getAttribute('aria-pressed') === 'true') return true;
						node.click(); return false;
					})()`),
								"opening the success destination",
							)
							await fill("#workflow-done-result", result)
							await fill("#workflow-sample", JSON.stringify({ items }))
							await click("Test workflow")
							await text("Would run an action for each item")
							expect(requested).toEqual([])
							await click("Save workflow")
							await until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll('button')].some(button =>
									button.textContent.trim() === 'Edit workflow' && button.getClientRects().length > 0)`),
								"the saved Workflow map",
							)
							await expect.poll(read, { timeout: 20_000 }).toMatchObject({
								revision: automation.revision + 1,
								nodes: {
									each_1: {
										type: "each",
										items: "{{trigger.body.items}}",
										max_items: 2,
										concurrency: 2,
										do: request,
										then: { out: "done", error: "review" },
									},
								},
							})
							const saved = (await read()).nodes?.each_1
							assert.ok(saved?.type === "each")
							assert.deepEqual(saved.do, request)
						}),
					TEST_API_KEY,
				)
				expect(requested).toEqual([])
				const run = async (names: ReadonlyArray<string>) => {
					const queued = await sdk.automations.runWithInput(automation.id, {
						input: { items: names.map((name) => ({ name })) },
					})
					return until(
						async () => {
							const saved = await sdk.automationRuns.retrieve(queued.id)
							return saved.status === "succeeded" || saved.status === "failed" ? saved : undefined
						},
						"the completed For each run",
						35_000,
					)
				}
				expect(await run(["first", "second"])).toMatchObject({
					status: "succeeded",
					session_id: null,
					result: "first, second",
					steps: [
						{ node: "route" },
						{
							node: "each_1",
							exit: "out",
							output: [{ body: { name: "first" } }, { body: { name: "second" } }],
						},
						{ node: "done" },
					],
				})
				expect(requested.toSorted()).toEqual([
					"https://inventory.example.com/entries/0/first",
					"https://inventory.example.com/entries/1/second",
				])
				expect(completed).toEqual(["second", "first"])
				expect(peak).toBe(2)
				expect(await run(["overflow", "extra", "third"])).toMatchObject({
					result: "Review the inventory items",
					steps: [
						{ node: "route" },
						{ node: "each_1", exit: "error", error: { type: "workflow_each_items_invalid" } },
						{ node: "review" },
					],
				})
				expect(requested).toHaveLength(2)
				expect(await run(["rejected"])).toMatchObject({
					result: "Review the inventory items",
					steps: [
						{ node: "route" },
						{ node: "each_1", exit: "error", error: { type: "http_status_refused" } },
						{ node: "review" },
					],
				})
				expect(requested).toHaveLength(3)
				expect(requested.at(-1)).toBe("https://inventory.example.com/entries/0/rejected")
			} finally {
				await sdk.close()
			}
		} finally {
			for (const finish of held.values()) {
				finish()
			}
			await worker?.stop()
			upstream.closeAllConnections()
			await new Promise<void>((resolve, reject) => {
				upstream.close((error) => (error === undefined ? resolve() : reject(error)))
			})
		}
	},
)

it.skipIf(!required && !chrome)(
	"adds Memory actions and child runs inside For each",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
			signal,
			waitForApply: true,
			fixture: {
				config: "apps/api/test/workerd/AutomationWorkflowFixture.stack.ts",
				stack: "AutomationWorkflowFixture",
				worker: "ApiWorker",
			},
		})
		const sdk = new Checkfu({
			dangerouslyAllowBrowser: true,
			baseURL: worker.baseUrl,
			apiKey: TEST_API_KEY,
		})
		try {
			const [store, automation, child] = await Promise.all([
				sdk.memoryStores.create({ name: "Reference notes" }),
				sdk.automations.create({
					name: "Read the notes",
					start: "done",
					nodes: { done: { type: "end" } },
				}),
				sdk.automations.create({
					name: "Read one report name",
					start: "done",
					nodes: { done: { type: "end", result: "{{trigger.body.name}}" } },
				}),
			])
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			await withDashboard(
				proxy,
				(dashboard) =>
					withChrome(chrome, async (browser) => {
						const { click, choose, fill } = connectionControls(browser)
						await browser.send("Page.navigate", {
							url: `${dashboard}/automations/${automation.id}`,
						})
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await click("Edit workflow")
						await click("Add step", "summary")
						await choose("workflow-step-kind", "each")
						await choose("workflow-step-position", "entry")
						await choose("workflow-each-add-action", "memory_read")
						await fill("#workflow-each-add-resource-memory_store_id", store.id)
						await fill("#workflow-each-add-resource-path", "{{trigger.item.path}}")
						await click("Insert step")
						await until(
							() =>
								browser.evaluate<boolean>(`(() => {
							const summary = [...document.querySelectorAll('summary')].find((entry) => entry.textContent.trim() === 'Add step');
							if (!summary) return false;
							if (!summary.parentElement.open) summary.click();
							return summary.parentElement.open;
						})()`),
							"opening the add step menu",
						)
						await choose("workflow-step-kind", "each")
						await choose("workflow-step-position", "entry")
						await choose("workflow-each-add-action", "run")
						await choose("workflow-each-add-child-automation", child.id)
						await fill("#workflow-each-add-child-input", '{"name":"{{trigger.item.name}}"}')
						await click("Insert step")
						await click("Save workflow")
						await expect
							.poll(() => sdk.automations.retrieve(automation.id), { timeout: 20_000 })
							.toMatchObject({
								start: "each_2",
								nodes: {
									each_2: {
										type: "each",
										then: { out: "each_1", error: null },
										do: {
											type: "run",
											automation_id: child.id,
											input: { name: "{{trigger.item.name}}" },
										},
									},
									each_1: {
										type: "each",
										then: { out: "done", error: null },
										do: {
											type: "memory",
											action: "read",
											memory_store_id: store.id,
											path: "{{trigger.item.path}}",
										},
									},
								},
							})
					}),
				TEST_API_KEY,
			)
		} finally {
			await sdk.close()
			await worker.stop()
		}
	},
)

it.skipIf(!required && !chrome)(
	"creates a parallel join with two named child workflows",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const chromePath = chrome
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const sdk = new Checkfu({
						baseURL: "https://api.test",
						apiKey: IN_PROCESS_KEY,
						dangerouslyAllowBrowser: true,
						fetch: (input, init) => apiFetch(new Request(input, init)),
					})
					try {
						const create = (name: string) =>
							sdk.automations.create({ name, start: "done", nodes: { done: { type: "end" } } })
						const parent = await create("Parent")
						const inventory = await create("Inventory")
						const shipment = await create("Shipment")
						await withDashboard(
							apiFetch,
							(dashboard) =>
								withChrome(chromePath, async (browser) => {
									const { click, choose, fill } = connectionControls(browser)
									await browser.send("Page.navigate", {
										url: `${dashboard}/automations/${parent.id}`,
									})
									await enterDashboardKey(browser, IN_PROCESS_KEY)
									await click("Sign in")
									await click("Edit workflow")
									await click("Add step", "summary")
									await choose("workflow-step-kind", "parallel")
									await choose("workflow-step-position", "entry")
									await fill("#workflow-parallel-add-branch-0", "inventory")
									await choose("workflow-parallel-add-branch-0-automation", inventory.id)
									await fill(
										"#workflow-parallel-add-branch-0-input",
										'{"sku":"{{trigger.body.sku}}"}',
									)
									await fill("#workflow-parallel-add-branch-1", "shipment")
									await choose("workflow-parallel-add-branch-1-automation", shipment.id)
									await click("Insert step")
									await click("Save workflow")
									await expect
										.poll(() => sdk.automations.retrieve(parent.id), { timeout: 20_000 })
										.toMatchObject({
											start: "parallel_1",
											nodes: {
												parallel_1: {
													type: "parallel",
													then: { out: "done", error: null },
													branches: {
														inventory: {
															automation_id: inventory.id,
															input: { sku: "{{trigger.body.sku}}" },
														},
														shipment: { automation_id: shipment.id },
													},
												},
											},
										})
								}),
							IN_PROCESS_KEY,
						)
					} finally {
						await sdk.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"authors three inline paths and inserts a step at the start of one path",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						baseURL: "https://api.test",
						apiKey: IN_PROCESS_KEY,
						dangerouslyAllowBrowser: true,
						fetch: (input, init) => apiFetch(new Request(input, init)),
					})
					try {
						const workflow = await client.automations.create({
							name: "Compare inventory and shipping",
							start: "done",
							nodes: { done: { type: "end" } },
						})
						await withDashboard(
							apiFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { click, choose } = connectionControls(browser)
									await browser.send("Page.navigate", {
										url: `${origin}/automations/${workflow.id}`,
									})
									await enterDashboardKey(browser, IN_PROCESS_KEY)
									await click("Sign in")
									await click("Edit workflow")
									const addStep = async () => {
										await browser.evaluate(`(() => {
									const menu = Array.from(document.querySelectorAll('summary'))
										.find((item) => item.textContent === 'Add step');
									if (menu?.parentElement && !menu.parentElement.open) menu.click();
								})()`)
									}
									await addStep()
									await choose("workflow-step-kind", "parallel-paths")
									await choose("workflow-step-position", "entry")
									await click("Insert step")
									await click("Add workflow path")
									await addStep()
									await choose("workflow-step-kind", "code")
									await choose("workflow-step-position", "branch:parallel_1:first")
									await click("Insert step")
									await click("Save workflow")
									await expect
										.poll(() => client.automations.retrieve(workflow.id), { timeout: 20_000 })
										.toMatchObject({
											start: "parallel_1",
											nodes: {
												parallel_1: {
													type: "parallel",
													branches: {
														first: { type: "inline", start: "code_1" },
														second: { type: "inline", start: "end_2" },
														branch_1: { type: "inline", start: "end_3" },
													},
													then: { out: "done", error: null },
												},
												code_1: { type: "code", then: { out: "end_1", error: null } },
												end_1: { type: "end" },
												end_2: { type: "end" },
											},
										})
								}),
							IN_PROCESS_KEY,
						)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
