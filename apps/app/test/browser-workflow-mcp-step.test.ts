import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"
import { AutomationGraph } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import {
	makeTestServer,
	TEST_API_KEY as IN_PROCESS_KEY,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"discovers and configures a Workflow MCP tool without calling it during authoring",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const token = `tool-account-${crypto.randomUUID()}`
		await withOAuthBrowser(
			async (fixture) => {
				const worker = await startAlchemyDev(fixture.providerUrl, fixture.providerUrl, undefined, {
					signal,
					oauthProviderUrl: fixture.providerUrl,
					fixture: {
						config: "apps/api/test/workerd/OAuthBrowser.stack.ts",
						stack: "OAuthBrowser",
						worker: "OAuthBrowserGateway",
						harness: true,
					},
				})
				fixture.attach(worker.baseUrl)
				const client = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: worker.baseUrl,
					apiKey: TEST_API_KEY,
				})
				try {
					const agent = await client.agents.create({ name: "Order intake", model: "gpt-4o-mini" })
					const environment = await client.environments.create({ name: "Order desk" })
					const vault = await client.vaults.create({ display_name: "Order accounts" })
					const credential = await client.vaults.credentials.create(vault.id, {
						display_name: "Order tool account",
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: [fixture.provider.server] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: secret(token),
						},
					})
					const prefixCredential = await client.vaults.credentials.create(vault.id, {
						display_name: "Shared order credential",
						auth: {
							type: "static_secret",
							scope: { match: "prefix", targets: [fixture.provider.server] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: secret(crypto.randomUUID()),
						},
					})
					const automation = await client.automations.create({
						name: "Check incoming orders",
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [userMessage("Check the reported order.")],
						start: "route",
						nodes: {
							route: {
								type: "if",
								cases: [
									{
										when: { all: [{ value: "{{trigger.body.order}}", op: "exists" }] },
										then: "done",
									},
								],
								else: "missing",
							},
							done: { type: "end", result: "Order checked" },
							missing: { type: "end", result: "Missing order number" },
						},
					})
					const retrieve = () => client.automations.retrieve(automation.id)
					const batch = await client.automations.create({
						name: "Check a batch of incoming orders",
						start: "batch",
						nodes: {
							batch: {
								type: "each",
								items: "{{trigger.body.orders}}",
								concurrency: 1,
								do: {
									type: "tool",
									target: { type: "mcp", url: fixture.provider.server, name: "echo" },
									vault_id: vault.id,
									credential_id: credential.id,
									arguments: {},
								},
								then: { out: "done", error: null },
							},
							done: { type: "end", result: "Batch checked" },
						},
					})
					await withChrome(
						chrome,
						async (browser) => {
							const { send, evaluate } = browser
							const { click, choose, fill, text } = connectionControls(browser)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: true,
							})
							const selectStep = (id: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
										const card = document.querySelector('[aria-label="Workflow map"] button[title=' + ${JSON.stringify(id)} + ']');
										if (!card) return false;
										if (card.getAttribute('aria-pressed') === 'true') return true;
										card.click(); return false;
									})()`),
									`opening workflow step ${id}`,
								)
							// The server saves before the page hears about it; leaving in between asks to confirm.
							const editorClosed = () =>
								until(
									() =>
										evaluate<boolean>(
											`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Edit workflow')`,
										),
									"the workflow editor closing after the save",
								)
							await send("Page.navigate", { url: `${fixture.origin}/automations/${automation.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await click("Add step", "summary")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('#workflow-step-kind option[value="mcp"]')?.textContent === 'MCP tool'`,
									),
								"MCP tool in the add-step menu",
								3500,
							)
							await choose("workflow-step-kind", "mcp")
							await choose("workflow-step-position", "route:route:case_1")
							await click("Choose Vault credential")
							await choose("workflow-mcp-add-vault", vault.id)
							const credentialOptions = () =>
								evaluate<ReadonlyArray<string>>(
									`Array.from(document.querySelectorAll('#workflow-mcp-add-credential option:not([disabled])'), option => option.value)`,
								)
							await until(
								async () => (await credentialOptions()).includes(credential.id),
								"a saved credential without first typing the server URL",
								5000,
							)
							expect(await credentialOptions()).toEqual([credential.id])
							await choose("workflow-mcp-add-credential", credential.id)
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById('workflow-mcp-add-url').value === ${JSON.stringify(fixture.provider.server)}`,
									),
								"the selected credential's exact server URL",
							)
							expect(await credentialOptions()).toContain(prefixCredential.id)
							expect(
								await evaluate<boolean>(`(() => {
								const url = document.getElementById('workflow-mcp-add-url');
								const form = url.closest('#workflow-add-step');
								return form.scrollWidth <= form.clientWidth + 1 && url.getBoundingClientRect().right <= innerWidth;
							})()`),
							).toBe(true)
							const listsBefore = fixture.mcp.lists.length
							await click("List tools")
							await click("Inspect echo")
							await text("Input schema")
							await click("Map arguments for echo")
							await fill("#workflow-mcp-add-arguments", "[]")
							await text("Enter a JSON object for the tool arguments.")
							await fill("#workflow-mcp-add-arguments", "{}")
							await fill("#workflow-sample", '{"order":"A-19","sequence":19}')
							const argument = "workflow-mcp-add-map-text"
							await choose(argument, "trigger.body.order")
							expect(
								await evaluate<boolean>(
									`document.querySelector('#${argument} option[value="trigger.body.sequence"]') === null`,
								),
							).toBe(true)
							await click("Insert step")
							expect(fixture.mcp.lists.slice(listsBefore)).not.toEqual([])
							expect(
								fixture.mcp.lists.slice(listsBefore).every((observed) => observed === token),
							).toBe(true)
							expect(fixture.mcp.calls).toEqual([])
							await selectStep("done")
							await fill("#workflow-done-result", "{{nodes.tool_1.output.0.text}}")
							await selectStep("tool_1")
							await fill("#workflow-sample", '{"order":19}')
							const listsBeforePreview = fixture.mcp.lists.length
							await click("Preview selected step")
							await text('The saved MCP field "text" expects string.')
							expect(fixture.mcp.calls).toEqual([])
							expect(fixture.mcp.lists).toHaveLength(listsBeforePreview)
							await fill("#workflow-sample", '{"order":"A-19"}')
							await click("Test workflow")
							await text("Would call MCP tool")
							expect(
								await evaluate<string>(
									`document.querySelector('[aria-label="Resolved tool arguments"]')?.textContent`,
								),
							).toBe(JSON.stringify({ text: "A-19" }, null, 2))
							expect(fixture.mcp.calls).toEqual([])
							expect(fixture.mcp.lists).toHaveLength(listsBeforePreview)
							expect((await retrieve()).revision).toBe(automation.revision)
							await click("Save workflow")
							await expect
								.poll(async () => (await retrieve()).revision)
								.toBe(automation.revision + 1)
							expect((await retrieve()).nodes?.["tool_1"]).toMatchObject({
								argument_fields: { text: ["string"] },
								arguments: { text: "{{trigger.body.order}}" },
							})
							await editorClosed()
							const savedDocument = await evaluate<number>("performance.timeOrigin")
							await send("Page.reload")
							await until(
								() => evaluate<boolean>(`performance.timeOrigin !== ${savedDocument}`),
								"the reloaded Automation page",
							)
							await click("Edit workflow")
							await selectStep("tool_1")
							await fill("#workflow-sample", '{"order":"A-19","order.id":"A-20","sequence":20}')
							await choose("workflow-tool_1-map-text", "trigger#/body/order.id")
							expect(
								await evaluate<boolean>(
									`document.querySelector('#workflow-tool_1-map-text option[value="trigger.body.sequence"]') === null`,
								),
							).toBe(true)
							expect(fixture.mcp.lists).toHaveLength(listsBeforePreview)
							expect(fixture.mcp.calls).toEqual([])
							await click("Save workflow")
							await until(
								() =>
									evaluate<boolean>(
										`[...document.querySelectorAll('[aria-label="Selected workflow node"] code')].some(element => element.textContent === 'echo')`,
									),
								"showing the saved tool in the read-only map",
							)
							await expect
								.poll(async () => (await retrieve()).revision)
								.toBe(automation.revision + 2)
							await editorClosed()
							await send("Page.navigate", { url: `${fixture.origin}/automations/${batch.id}` })
							await click("Edit workflow")
							await selectStep("batch")
							await fill("#workflow-sample", '{"orders":[{"order/id":"B-1","sequence":1}]}')
							await click("List tools")
							await click("Inspect echo")
							await click("Map arguments for echo")
							await choose("workflow-batch-action-map-text", "trigger#/item/order~1id")
							const listsBeforeEachPreview = fixture.mcp.lists.length
							await click("Preview selected step")
							await text("Would run an action for each item")
							expect(fixture.mcp.lists).toHaveLength(listsBeforeEachPreview)
							expect(fixture.mcp.calls).toEqual([])
							await click("Save workflow")
							await expect
								.poll(() => client.automations.retrieve(batch.id))
								.toMatchObject({
									nodes: {
										batch: {
											do: {
												argument_fields: { text: ["string"] },
												arguments: { text: "{{trigger#/item/order~1id}}" },
											},
										},
									},
								})
						},
						{ arguments: fixture.browserArguments },
					)
					const saved = await retrieve()
					expect(saved.nodes?.["tool_1"]).toMatchObject({
						type: "tool",
						target: { type: "mcp", url: fixture.provider.server, name: "echo" },
						vault_id: vault.id,
						credential_id: credential.id,
						arguments: { text: "{{trigger#/body/order.id}}" },
						then: { out: "done" },
					})
					const graph = Schema.decodeSync(AutomationGraph)({
						start: saved.start,
						nodes: saved.nodes,
					})
					const preview = await client.automations.test({
						...graph,
						trigger: { body: { order: "A-19", "order.id": "A-20" } },
					})
					expect(preview.action).toEqual({
						type: "tool",
						node: "tool_1",
						name: "echo",
						arguments: { text: "A-20" },
					})
					expect(JSON.stringify(preview)).not.toContain(token)
					expect(fixture.mcp.calls).toEqual([])
					const run = await client.automations.runWithInput(automation.id, {
						input: { order: "A-19", "order.id": "A-20" },
					})
					await expect
						.poll(() => client.automationRuns.retrieve(run.id), { timeout: 20_000 })
						.toMatchObject({
							status: "succeeded",
							result: "echo:A-20",
							steps: [{ node: "route" }, { node: "tool_1", exit: "out" }, { node: "done" }],
						})
					expect(fixture.mcp.calls).toMatchObject([
						{ tool: "echo", arguments: { text: "A-20" }, token },
					])
					const batchRun = await client.automations.runWithInput(batch.id, {
						input: { orders: [{ "order/id": "B-2" }, { "order/id": "B-3" }] },
					})
					await expect
						.poll(() => client.automationRuns.retrieve(batchRun.id), { timeout: 20_000 })
						.toMatchObject({ status: "succeeded", session_id: null, result: "Batch checked" })
					expect(fixture.mcp.calls.slice(1)).toMatchObject([
						{ tool: "echo", arguments: { text: "B-2" }, token },
						{ tool: "echo", arguments: { text: "B-3" }, token },
					])
				} finally {
					try {
						await client.close()
					} finally {
						await worker.stop()
					}
				}
			},
			{ staticAccounts: { withTools: token, withoutTools: crypto.randomUUID() } },
		)
	},
)

it.skipIf(!required && !chrome).for(["direct", "named"] as const)(
	"maps samples with saved MCP fields using a %s connection",
	{ timeout: 120_000, tags: ["acceptance"] },
	async (source) => {
		assert.ok(chrome)
		const named = source === "named"
		const lists: Array<{ server_url: string }> = []
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: IN_PROCESS_KEY,
						fetch: apiFetch,
					})
					try {
						const url = "https://mcp.example.com/mcp"
						const vault = await client.vaults.create({ display_name: "Orders" })
						const credential = await client.vaults.credentials.create(vault.id, {
							display_name: "Order tool account",
							auth: {
								type: "static_secret",
								scope: named
									? { match: "prefix", targets: ["https://mcp.example.com/"] }
									: { match: "exact", targets: [url] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: secret("order-tool-test-token"),
							},
						})
						const wrong = await client.vaults.credentials.create(vault.id, {
							display_name: "Unrelated account",
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: ["https://other.example.com/mcp"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: secret("other-tool-test-token"),
							},
						})
						const server = named ? "connection:orders" : url
						const argumentFields = {
							text: ["string"],
							count: ["integer"],
							active: ["boolean"],
						} as const
						const automation = await client.automations.create({
							name: "Map order fields",
							start: "echo",
							...(named ? { connections: { orders: url } } : {}),
							nodes: {
								echo: {
									type: "tool",
									target: { type: "mcp", url: server, name: "echo" },
									vault_id: vault.id,
									credential_id: credential.id,
									argument_fields: argumentFields,
									arguments: {},
									then: { out: named ? "script" : "done", error: null },
								},
								...(named
									? {
											script: {
												type: "code" as const,
												script: "return {}",
												tools: {
													lookup: {
														target: { type: "mcp" as const, url: server, name: "echo" },
														vault_id: vault.id,
														credential_id: credential.id,
													},
												},
												then: { out: "iteration", error: null },
											},
											iteration: {
												type: "each" as const,
												items: "{{trigger.body.items}}",
												do: {
													type: "tool" as const,
													target: { type: "mcp" as const, url: server, name: "process_order" },
													vault_id: vault.id,
													credential_id: credential.id,
													arguments: {},
													idempotent: true,
													retry: { max_attempts: 3, backoff_seconds: 1 },
												},
												then: { out: "script_iteration", error: null },
											},
											script_iteration: {
												type: "each" as const,
												items: "{{trigger.body.items}}",
												do: {
													type: "code" as const,
													script: "return {}",
													tools: {
														batch: {
															target: { type: "mcp" as const, url: server, name: "sync_batch" },
															vault_id: vault.id,
															credential_id: credential.id,
														},
													},
												},
												then: { out: "done", error: null },
											},
										}
									: {}),
								done: { type: "end" },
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
									await enterDashboardKey(browser, IN_PROCESS_KEY)
									await click("Sign in")
									await click("Edit workflow")
									const options = () =>
										browser.evaluate<Array<string>>(
											`Array.from(document.querySelectorAll('#workflow-echo-credential option:not([disabled])'), option => option.value)`,
										)
									expect(
										await until(async () => {
											const ids = await options()
											return ids.includes(credential.id) ? ids : undefined
										}, "credentials matching the resolved MCP URL"),
									).toEqual([credential.id])
									expect(await options()).not.toContain(wrong.id)
									await fill("#workflow-sample", '{"text":"A-19","count":19,"fraction":1.5}')
									await choose("workflow-echo-map-text", "trigger.body.text")
									await choose("workflow-echo-map-count", "trigger.body.count")
									expect(
										await browser.evaluate<boolean>(
											`document.querySelector('#workflow-echo-map-count option[value="trigger.body.fraction"]') === null`,
										),
									).toBe(true)
									await fill("#workflow-sample", '{"text":"A-19","count":1.5}')
									await click("Preview selected step")
									await text('The saved MCP field "count" expects integer.')
									await fill("#workflow-sample", " ")
									expect(
										await browser.evaluate<string>(
											'document.querySelector("#workflow-echo-map-count")?.selectedOptions[0]?.textContent',
										),
									).toBe("trigger.body.count · unavailable in sample")
									await choose("workflow-echo-map-count", "")
									expect(
										await browser.evaluate<string>(
											'document.querySelector("#workflow-echo-arguments")?.value',
										),
									).not.toContain("trigger.body.count")
									expect(
										await browser.evaluate<boolean>(
											'document.querySelector("#workflow-echo-value-count") instanceof HTMLInputElement',
										),
									).toBe(true)
									await fill("#workflow-echo-value-count", "0")
									await choose("workflow-echo-value-active", "false")
									await fill("#workflow-sample", '{"text":"A-19"}')
									await click("Preview selected step")
									await text("Would call MCP tool")
									const resolved = await until(
										() =>
											browser.evaluate<string>(
												`document.querySelector('[aria-label="Resolved tool arguments"]')?.textContent`,
											),
										"the mapped text and typed literals in Preview",
									)
									expect(JSON.parse(resolved)).toEqual({ text: "A-19", count: 0, active: false })
									await until(
										() =>
											browser.evaluate<boolean>(
												`!document.body.innerText.includes('expects integer.')`,
											),
										"clearing the invalid sample error",
									)
									await click("Save workflow")
									await expect
										.poll(() => client.automations.retrieve(automation.id))
										.toMatchObject({
											nodes: {
												echo: {
													target: { type: "mcp", url: server, name: "echo" },
													argument_fields: argumentFields,
													arguments: {
														text: "{{trigger.body.text}}",
														count: 0,
														active: false,
													},
												},
											},
										})
									expect(
										await browser.evaluate<number>(
											`performance.getEntriesByName(new URL('/connections/tools', location.origin).href).length`,
										),
									).toBe(0)
									if (!named) {
										await click("Edit workflow")
										await choose("workflow-echo-repeatable", "yes")
										await choose("workflow-echo-attempts", "3")
										await fill("#workflow-echo-name", " echo ")
										expect(
											await browser.evaluate<string>(
												'document.querySelector("#workflow-echo-attempts")?.value',
											),
										).toBe("3")
										await fill("#workflow-echo-name", "create_order")
										expect(
											await browser.evaluate(`({
												credential: document.querySelector("#workflow-echo-credential")?.value,
												repeatable: document.querySelector("#workflow-echo-repeatable")?.value,
												attempts: document.querySelector("#workflow-echo-attempts") !== null,
											})`),
										).toEqual({ credential: credential.id, repeatable: "no", attempts: false })
										await choose("workflow-echo-repeatable", "yes")
										await fill("#workflow-echo-url", "https://other.example.com/mcp")
										expect(
											await browser.evaluate<string>(
												'document.querySelector("#workflow-echo-credential")?.value',
											),
										).toBe("")
										await choose("workflow-echo-credential", wrong.id)
										await fill("#workflow-echo-name", "create_order")
										await click("Save workflow")
										await expect
											.poll(
												async () => (await client.automations.retrieve(automation.id)).nodes?.echo,
											)
											.toMatchObject({
												target: {
													type: "mcp",
													url: "https://other.example.com/mcp",
													name: "create_order",
												},
												credential_id: wrong.id,
											})
										const saved = (await client.automations.retrieve(automation.id)).nodes?.echo
										expect(saved).not.toHaveProperty("idempotent")
										expect(saved).not.toHaveProperty("retry")
									}
									if (named) {
										await click("Edit workflow")
										await click("List tools")
										await text("Find an order")
										const expected = {
											server_url: url,
											vault_id: vault.id,
											credential_id: credential.id,
										}
										expect(lists).toEqual([expected])
										await until(
											() =>
												browser.evaluate<boolean>(`(() => {
												const node = document.querySelector('button[title="script"][aria-pressed]');
												if (!node) return false;
												node.click();
												return true;
											})()`),
											"the script step using the same connection",
										)
										await click("Edit lookup")
										await until(
											() =>
												browser.evaluate<boolean>(
													`Array.from(document.querySelectorAll('#workflow-script-script-tool-credential option:not([disabled])')).some(option => option.value === ${JSON.stringify(credential.id)})`,
												),
											"a matching credential for the declared script tool",
										)
										await click("List tools")
										await text("Find an order")
										expect(lists).toEqual([expected, expected])
										await choose("workflow-script-script-tool-repeatable", "yes")
										await choose("workflow-script-script-tool-attempts", "3")
										await click("Use find_order")
										expect(
											await browser.evaluate<string>(
												'document.querySelector("#workflow-script-script-tool-repeatable")?.value',
											),
										).toBe("no")
										await click("Save script tool")
										await click("Save workflow")
										await expect
											.poll(
												async () =>
													(await client.automations.retrieve(automation.id)).nodes?.script,
											)
											.toMatchObject({
												type: "code",
												tools: {
													lookup: { target: { type: "mcp", url: server, name: "find_order" } },
												},
											})
										const saved = (await client.automations.retrieve(automation.id)).nodes?.script
										assert.ok(saved?.type === "code")
										expect(saved.tools?.lookup?.idempotent).toBeUndefined()
										expect(saved.tools?.lookup?.retry).toBeUndefined()
										await click("Edit workflow")
										await click("Edit lookup")
										await fill("#workflow-script-script-tool-url", "connection:missing")
										await text("Choose an existing named connection.")
										expect(lists).toHaveLength(2)
										await click("Cancel script tool")
										await click("Named connections", "summary")
										await fill("#workflow-connection-name", "orders")
										await fill("#workflow-connection-url", "https://mcp.example.com/next")
										await click("Update connection")
										await text("Review connection update")
										const review = await browser.evaluate<string>(
											`document.querySelector('[aria-label="Review connection update"]')?.textContent ?? ""`,
										)
										expect(review).toContain(url)
										expect(review).toContain("https://mcp.example.com/next")
										expect(review).toContain("echo")
										expect(review).toContain("lookup")
										expect(review).toContain("find_order")
										expect(review).toContain("Protect the write")
										expect(review).toContain("iteration")
										expect(review).toContain("process_order")
										expect(review).toContain("3 attempts")
										expect(review).toContain("script_iteration")
										expect(review).toContain("batch")
										expect(review).toContain("sync_batch")
										await click("Cancel connection update")
										const connections = await browser.evaluate<string>(
											`Array.from(document.querySelectorAll('details summary')).find(
												(summary) => summary.textContent === "Named connections",
											)?.parentElement?.innerText ?? ""`,
										)
										expect(connections).toContain(url)
										expect(connections).not.toContain("https://mcp.example.com/next")
										expect((await client.automations.retrieve(automation.id)).connections).toEqual({
											orders: url,
										})
										await click("Update connection")
										await click("Confirm connection update")
										await click("Save workflow")
										await expect
											.poll(
												async () => (await client.automations.retrieve(automation.id)).connections,
											)
											.toEqual({ orders: "https://mcp.example.com/next" })
										expect(
											(await client.automations.retrieve(automation.id)).nodes?.iteration,
										).toMatchObject({
											do: {
												target: { url: "connection:orders" },
												credential_id: credential.id,
												idempotent: true,
												retry: { max_attempts: 3 },
											},
										})
										expect(lists).toHaveLength(2)
									}
								}),
							IN_PROCESS_KEY,
							undefined,
							undefined,
							{
								async previewMcpTools(request) {
									lists.push(request)
									return {
										status: "listed",
										catalog: false,
										tools: [
											{ name: "find_order", description: "Find an order", effect: "destructive" },
										],
									}
								},
							},
						)
						expect((await client.automations.runs.list(automation.id)).data).toEqual([])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
