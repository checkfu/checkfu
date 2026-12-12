import assert from "node:assert/strict"
import { createServer } from "node:http"
import { Checkfu } from "@checkfu/sdk"
import { Redacted } from "effect"
import { expect, it } from "vitest"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"authors a scoped HTTP request from the Workflow map and follows its saved outcomes",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const token = `receipt-${crypto.randomUUID()}`
		const target = "https://orders.example.com/receipts"
		const requests: Array<{
			method: string | undefined
			url: string | ReadonlyArray<string> | undefined
			authorization: string | undefined
			contentType: string | undefined
			reference: string | ReadonlyArray<string> | undefined
			body: string
		}> = []
		const upstream = createServer((request, response) => {
			void (async () => {
				const chunks: Array<Buffer> = []
				for await (const chunk of request) {
					assert.ok(Buffer.isBuffer(chunk))
					chunks.push(chunk)
				}
				const body = Buffer.concat(chunks).toString("utf8")
				requests.push({
					method: request.method,
					url: request.headers["x-fixture-provider-url"],
					authorization: request.headers.authorization,
					contentType: request.headers["content-type"],
					reference: request.headers["x-order-reference"],
					body,
				})
				const received = body === '{"order":"A-19"}'
				response.writeHead(received ? 201 : 422, { "content-type": "application/json" })
				response.end(JSON.stringify(received ? { receipt: "RC-19" } : { message: "Invalid order" }))
			})().catch(() => response.destroy())
		})
		await new Promise<void>((resolve) => {
			upstream.listen(0, "127.0.0.1", resolve)
		})
		const address = upstream.address()
		assert.ok(address !== null && typeof address === "object")
		const upstreamUrl = `http://127.0.0.1:${address.port}`
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(upstreamUrl, upstreamUrl, undefined, {
				oauthProviderUrl: upstreamUrl,
				signal,
				fixture: {
					config: "apps/api/test/workerd/WorkflowToolFixture.stack.ts",
					stack: "WorkflowToolFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { baseUrl } = worker
			const client = new Checkfu({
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
				const agent = await client.agents.create({ name: "Order intake", model: "gpt-4o-mini" })
				const environment = await client.environments.create({ name: "Order desk" })
				const vault = await client.vaults.create({ display_name: "Order accounts" })
				const makeCredential = (name: string, url: string) =>
					client.vaults.credentials.create(vault.id, {
						display_name: name,
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: [url] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: Redacted.make(token),
						},
					})
				const account = await makeCredential("Receipt publisher", target)
				const other = await makeCredential(
					"Inventory reader",
					"https://orders.example.com/inventory",
				)
				const initial = await client.automations.create({
					name: "Register receipts",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [userMessage("Register the order.")],
					start: "route",
					nodes: {
						route: {
							type: "if",
							cases: [
								{
									when: { all: [{ op: "exists", value: "{{trigger.body.order}}" }] },
									then: "done",
								},
							],
							else: "review",
						},
						done: { type: "end", result: "Order filed" },
						review: { type: "end", result: "Check the order" },
					},
				})
				const read = () => client.automations.retrieve(initial.id)
				const body = '{"order":"{{trigger.body.order}}"}'
				await withDashboard(
					proxy,
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							const { click, choose, fill, text } = connectionControls(browser)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: true,
							})
							await send("Page.navigate", { url: `${origin}/automations/${initial.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await click("Add step", "summary")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('#workflow-step-kind option[value="http"]')?.textContent === 'HTTP request'`,
									),
								"HTTP request in the add-step menu",
								3500,
							)
							await choose("workflow-step-kind", "http")
							await choose("workflow-step-position", "route:route:case_1")
							await click("Insert step")
							await fill("#workflow-http_1-url", "http://orders.example.com/receipts")
							await until(
								() =>
									evaluate<boolean>(`document.querySelector('#workflow-http_1-url')?.getAttribute('aria-invalid') === 'true' &&
								[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Save workflow' && button.disabled)`),
								"blocking an invalid destination",
							)
							await fill("#workflow-http_1-url", target)
							await choose("workflow-http_1-method", "POST")
							expect(
								await evaluate<boolean>(`(() => {
							const panel = document.querySelector('[aria-label="Selected workflow node"]');
							const url = document.getElementById('workflow-http_1-url').getBoundingClientRect();
							const method = document.getElementById('workflow-http_1-method').getBoundingClientRect();
							return method.bottom < url.top && url.right <= innerWidth && panel.scrollWidth <= panel.clientWidth + 1;
						})()`),
							).toBe(true)
							await fill("#workflow-http_1-headers", "Authorization: placeholder")
							await text("Use a Vault credential for Authorization.")
							await fill(
								"#workflow-http_1-headers",
								"Content-Type: application/json\nX-Order-Reference: {{trigger.body.order}}",
							)
							await fill("#workflow-http_1-body", body)
							await choose("workflow-http_1-method", "GET")
							await until(
								() => evaluate<boolean>(`document.getElementById('workflow-http_1-body') === null`),
								"GET hides the request body",
							)
							await choose("workflow-http_1-method", "POST")
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById('workflow-http_1-body')?.value === ${JSON.stringify(body)}`,
									),
								"POST restores the unsaved request body",
							)
							await click("Choose Vault credential")
							await choose("workflow-http_1-vault", vault.id)
							await choose("workflow-http_1-credential", account.id)
							expect(
								await evaluate<boolean>(
									`[...document.getElementById('workflow-http_1-credential').options].every(option => option.value !== ${JSON.stringify(other.id)})`,
								),
							).toBe(true)
							await choose("workflow-http_1-error", "review")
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
							await selectStep("done")
							await fill("#workflow-done-result", "Receipt {{nodes.http_1.output.body.receipt}}")
							await selectStep("http_1")
							await fill("#workflow-sample", '{"order":"A-19"}')
							await click("Test workflow")
							await text("Would send HTTP request")
							await text("Preview stops before sending the request.")
							expect(requests).toEqual([])
							expect((await read()).revision).toBe(initial.revision)
							await click("Save workflow")
							await until(
								() =>
									evaluate<boolean>(
										`[...document.querySelectorAll('[aria-label="Selected workflow node"] code')].some(element => element.textContent.trim() === 'POST ' + ${JSON.stringify(target)})`,
									),
								"the saved request in the read-only map",
							)
							await expect.poll(async () => (await read()).revision).toBe(initial.revision + 1)
						}),
					TEST_API_KEY,
				)
				expect((await read()).nodes?.["http_1"]).toEqual({
					type: "http",
					method: "POST",
					url: target,
					headers: {
						"Content-Type": "application/json",
						"X-Order-Reference": "{{trigger.body.order}}",
					},
					body,
					credential: { vault_id: vault.id, credential_id: account.id },
					then: { out: "done", error: "review" },
				})
				expect(requests).toEqual([])
				for (const [order, node, exit, result] of [
					["A-19", "done", "out", "Receipt RC-19"],
					["invalid", "review", "error", "Check the order"],
				] as const) {
					const run = await client.automations.runWithInput(initial.id, { input: { order } })
					await expect
						.poll(() => client.automationRuns.retrieve(run.id), { timeout: 20_000 })
						.toMatchObject({
							status: "succeeded",
							result,
							steps: [{ node: "route", exit: "case_1" }, { node: "http_1", exit }, { node }],
						})
				}
				expect(requests).toEqual(
					["A-19", "invalid"].map((order) => ({
						method: "POST",
						url: target,
						authorization: `Bearer ${token}`,
						contentType: "application/json",
						reference: order,
						body: JSON.stringify({ order }),
					})),
				)
				expect((await client.sessions.list()).data).toEqual([])
			} finally {
				await client.close()
			}
		} finally {
			try {
				await worker?.stop()
			} finally {
				upstream.closeAllConnections()
				await new Promise<void>((resolve, reject) => {
					upstream.close((error) => (error ? reject(error) : resolve()))
				})
			}
		}
	},
)
