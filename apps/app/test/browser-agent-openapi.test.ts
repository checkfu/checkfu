import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { text } from "node:stream/consumers"
import { Checkfu } from "@checkfu/sdk"
import { Effect, Redacted } from "effect"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "../../api/test/workerd/FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import {
	makeTestServer,
	TEST_API_KEY as DASHBOARD_API_KEY,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const inventoryOrigin = "https://inventory-fixture.example.com"
const base = inventoryOrigin + "/catalog"
const accountToken = "inventory-fixture-credential"
const createEntry = "/entries"
const readEntry = (version: number) => `/v${version}/entries/{id}`
const titleSchema = {
	type: "object",
	properties: { title: { type: "string" } },
	required: ["title"],
}

const document = (version: number) => ({
	openapi: "3.1.0",
	info: { title: "Inventory", version: String(version) },
	servers: [{ url: base }],
	paths: {
		[readEntry(version)]: {
			get: {
				operationId: "getEntry",
				parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
				responses: {
					"200": {
						description: "Stored entry",
						content: { "application/json": { schema: titleSchema } },
					},
				},
			},
		},
		[createEntry]: {
			post: {
				operationId: "addEntry",
				requestBody: { required: true, content: { "application/json": { schema: titleSchema } } },
				responses: {
					"202": {
						description: "Accepted",
						content: { "text/plain": { schema: { type: "string" } } },
					},
				},
			},
		},
		"/excluded": {
			post: { operationId: "excludedEntry", responses: { "204": { description: "Excluded" } } },
		},
	},
})

const startInventory = async () => {
	const entries = new Map([["seed", { title: "Seeded entry" }]])
	const calls: Array<{
		method: string | undefined
		target: string
		body: string
		auth: string | undefined
	}> = []
	const respond = async (request: IncomingMessage, response: ServerResponse) => {
		const target = request.headers["x-fixture-provider-url"]
		if (typeof target !== "string") {
			response.writeHead(404).end()
			return
		}
		const auth = request.headers.authorization
		const body = await text(request)
		calls.push({ method: request.method, target, body, auth })
		if (auth !== `Bearer ${accountToken}`) {
			response.writeHead(403).end()
			return
		}
		const get = /^\/catalog\/v([12])\/entries\/([^/]+)$/u.exec(new URL(target).pathname)
		if (request.method === "GET" && get !== null) {
			const entry = entries.get(get[2] ?? "")
			if (entry !== undefined) {
				response
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ title: `v${get[1]} ${entry.title}` }))
				return
			}
		}
		if (request.method === "POST" && target === base + createEntry) {
			const entry = JSON.parse(body) as { title: string }
			entries.set("created", entry)
			response.writeHead(202, { "content-type": "text/plain" }).end("Entry queued")
			return
		}
		response.writeHead(404).end()
	}
	const server = createServer((request, response) => {
		void respond(request, response).catch(() => {
			if (response.headersSent) {
				response.destroy()
			} else {
				response.writeHead(500).end()
			}
		})
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	assert.ok(address !== null && typeof address !== "string")
	return {
		url: `http://127.0.0.1:${address.port}`,
		calls,
		entries,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
			}),
	}
}

it.skipIf(!required && !chrome)(
	"maps an OpenAPI argument from a sample delivery and saves the canonical reference",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: DASHBOARD_API_KEY,
						fetch: apiFetch,
					})
					try {
						const vault = await client.vaults.create({ display_name: "Inventory accounts" })
						const credential = await client.vaults.credentials.create(vault.id, {
							auth: {
								type: "static_secret",
								token: Redacted.make(accountToken),
								scope: { match: "prefix", targets: [`${base}/`] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							},
						})
						const automation = await client.automations.create({
							name: "Read an inventory entry",
							start: "read",
							nodes: {
								read: {
									type: "tool",
									target: {
										type: "openapi",
										url: base,
										operation: {
											name: "getEntry",
											method: "get",
											path: readEntry(1),
											description: "Read an item",
											parameters: [
												{ name: "id", in: "path", required: true, style: "simple", explode: false },
											],
											input_schema: { type: "object" },
										},
									},
									vault_id: vault.id,
									credential_id: credential.id,
									arguments: { path: { id: "seed" } },
									then: { out: "done", error: null },
								},
								done: { type: "end" },
							},
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, fill, text } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}`,
								})
								await enterDashboardKey(browser, DASHBOARD_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await fill("#workflow-sample", '{"id":"seed"}')
								await choose("workflow-read-map-path-id", "trigger.body.id")
								await click("Test workflow")
								await text("Would call OpenAPI operation")
								await click("Save workflow")
								await expect
									.poll(() => client.automations.retrieve(automation.id))
									.toMatchObject({
										nodes: { read: { arguments: { path: { id: "{{trigger.body.id}}" } } } },
									})
							}),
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
	"authors a Workflow OpenAPI operation and runs the exact saved request",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const inventory = await startInventory()
		try {
			await withOAuthBrowser(async (fixture) => {
				const worker = await startAlchemyDev(inventory.url, inventory.url, undefined, {
					fixture: {
						config: "apps/api/test/workerd/OAuthBrowser.stack.ts",
						stack: "OAuthBrowser",
						worker: "OAuthBrowserGateway",
						harness: true,
					},
					oauthProviderUrl: inventory.url,
					oauthProviderOrigin: inventoryOrigin,
					signal,
				})
				fixture.attach(worker.baseUrl)
				const sdk = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: worker.baseUrl,
					apiKey: TEST_API_KEY,
				})
				const api = piSessionHelpers({
					baseUrl: () => worker.baseUrl,
					agentId: () => "",
					environmentId: () => "",
				})
				try {
					const agent = await sdk.agents.create({
						name: "Inventory assistant",
						model: "gpt-4o-mini",
					})
					const env = await sdk.environments.create({ name: "Inventory desk" })
					const vault = await sdk.vaults.create({ display_name: "Inventory accounts" })
					const makeAccount = (name: string, target: string) =>
						api.createResource(`/v1/vaults/${vault.id}/credentials`, {
							display_name: name,
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: [target] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: accountToken,
							},
						})
					const account = await makeAccount("Inventory account", `${base}/v1/entries/seed`)
					const nextAccount = await makeAccount("New inventory account", `${base}/v2/entries/seed`)
					const other = await makeAccount(
						"Other account",
						"https://unrelated.example.com/entries/seed",
					)
					const automation = await sdk.automations.create({
						name: "Read an inventory entry",
						agent: agent.id,
						environment_id: env.id,
						initial_events: [userMessage("Read the inventory entry.")],
						start: "result",
						nodes: { result: { type: "end", result: "Ready" } },
					})
					const read = () => sdk.automations.retrieve(automation.id)
					await withChrome(
						chrome,
						async (browser) => {
							const { send, evaluate } = browser
							const { click, choose, fill, text } = connectionControls(browser)
							const openNode = (id: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
									const node = document.querySelector('[aria-label="Workflow map"] button[title="' + ${JSON.stringify(id)} + '"]');
									if (!node) return false;
									if (node.getAttribute('aria-pressed') === 'true') return true;
									node.click(); return false;
								})()`),
									`opening the ${id} step`,
								)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 840,
								deviceScaleFactor: 1,
								mobile: true,
							})
							await send("Page.navigate", { url: `${fixture.origin}/automations/${automation.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await fill("#workflow-sample", '{"id":"seed"}')
							await click("Add step", "summary")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('#workflow-step-kind option[value="openapi"]')?.textContent === 'OpenAPI operation'`,
									),
								"OpenAPI operation in the add-step menu",
								3500,
							)
							await choose("workflow-step-kind", "openapi")
							await choose("workflow-step-position", "entry")
							await click("Import an OpenAPI document", "summary")
							expect(
								await evaluate<boolean>(
									`document.getElementById('workflow-openapi-add-json').getBoundingClientRect().right <= innerWidth`,
								),
							).toBe(true)
							await fill("#workflow-openapi-add-json", JSON.stringify(document(1)))
							await click("List operations")
							await choose("workflow-openapi-add-operation", "getEntry")
							await click("Input schema", "summary")
							await text("GET /v1/entries/{id}")
							await click("Choose Vault credential")
							await choose("workflow-openapi-add-vault", vault.id)
							await choose("workflow-openapi-add-credential", account.id)
							expect(
								await evaluate<boolean>(
									`[...document.getElementById('workflow-openapi-add-credential').options].every(option => option.value !== ${JSON.stringify(other.id)})`,
								),
							).toBe(true)
							await choose("workflow-openapi-add-map-path-id", "trigger.body.id")
							await click("Insert step")
							await openNode("result")
							await fill("#workflow-result-result", "{{nodes.tool_1.output.body.title}}")
							await click("Test workflow")
							await text("Would call OpenAPI operation")
							expect(inventory.calls).toEqual([])
							await click("Save workflow")
							await expect.poll(read).toMatchObject({
								revision: automation.revision + 1,
								start: "tool_1",
								nodes: {
									tool_1: {
										type: "tool",
										target: {
											type: "openapi",
											url: base,
											operation: {
												name: "getEntry",
												method: "get",
												path: readEntry(1),
												parameters: [{ name: "id", in: "path", required: true }],
											},
										},
										vault_id: vault.id,
										credential_id: account.id,
										arguments: { path: { id: "{{trigger.body.id}}" } },
										then: { out: "result" },
									},
								},
							})
							await click("Edit workflow")
							await openNode("tool_1")
							await click("Choose a different operation", "summary")
							await fill("#workflow-tool_1-json", JSON.stringify(document(2)))
							await click("List operations")
							await until(
								() =>
									evaluate<boolean>(`(() => {
								const select = document.getElementById('workflow-tool_1-operation');
								return select?.value === '' && [...select.options].some(option => option.textContent.includes('/v2/entries'));
							})()`),
								"offering the changed operation as a new selection",
							)
							await choose("workflow-tool_1-operation", "getEntry")
							await choose("workflow-tool_1-credential", nextAccount.id)
							await click("Save workflow")
							await expect.poll(read).toMatchObject({
								revision: automation.revision + 2,
								nodes: {
									tool_1: {
										target: { operation: { name: "getEntry", path: readEntry(2) } },
										credential_id: nextAccount.id,
										arguments: { path: { id: "{{trigger.body.id}}" } },
										then: { out: "result" },
									},
								},
							})
						},
						{ arguments: fixture.browserArguments },
					)
					expect(inventory.calls).toEqual([])
					const run = await sdk.automations.runWithInput(automation.id, { input: { id: "seed" } })
					await expect
						.poll(() => sdk.automationRuns.retrieve(run.id), { timeout: 20_000 })
						.toMatchObject({
							status: "succeeded",
							result: "v2 Seeded entry",
							steps: [{ node: "tool_1", exit: "out" }, { node: "result" }],
						})
					expect(inventory.calls).toEqual([
						{
							method: "GET",
							target: `${base}/v2/entries/seed`,
							body: "",
							auth: `Bearer ${accountToken}`,
						},
					])
				} finally {
					try {
						await sdk.close()
					} finally {
						await worker.stop()
					}
				}
			})
		} finally {
			await inventory.close()
		}
	},
)

const asks = {
	first: "Read the seeded entry",
	write: "Add an approved entry",
	deny: "Add a denied entry",
	bad: "Read using invalid input",
	excluded: "Run the excluded entry operation",
	unattended: "Add an unattended entry",
	old: "Read the created entry with the original version",
	latest: "Read the seed with the new version",
}

it.skipIf(!required && !chrome)(
	"authors and runs exact OpenAPI operations from two Agent versions",
	{ timeout: 600_000, tags: ["acceptance"] },
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the OpenAPI authoring journey")
		const phases: Array<string> = []
		const logs: Array<string> = []
		const inventory = await startInventory()
		const seen = new Map<string, number>()
		const model = await startFakeOpenAIResponsesServer(({ lastUserText, toolOutputs }) => {
			const first = seen.get(lastUserText) ?? toolOutputs.length
			seen.set(lastUserText, first)
			const step = toolOutputs.length - first
			const write =
				lastUserText === asks.write ||
				lastUserText === asks.deny ||
				lastUserText === asks.unattended
			const operation = write
				? "addEntry"
				: lastUserText === asks.excluded
					? "excludedEntry"
					: "getEntry"
			if (step === 0) {
				return { kind: "tool_call", name: "tool_search", arguments: { query: operation } }
			}
			if (step === 1) {
				return {
					kind: "tool_call",
					name: `mcp__inventory__${operation}`,
					arguments: write
						? { body: { title: lastUserText } }
						: lastUserText === asks.bad || lastUserText === asks.excluded
							? {}
							: { path: { id: lastUserText === asks.old ? "created" : "seed" } },
				}
			}
			return { kind: "reply", text: toolOutputs.at(-1) ?? "Call finished" }
		})
		const git = await startFakeGitHubServer([])
		try {
			await withOAuthBrowser(async (browserFixture) => {
				const worker = await startAlchemyDev(model.baseUrl, git.baseUrl, undefined, {
					fixture: {
						config: "apps/api/test/workerd/OAuthBrowser.stack.ts",
						stack: "OAuthBrowser",
						worker: "OAuthBrowserGateway",
						harness: true,
					},
					oauthProviderUrl: inventory.url,
					oauthProviderOrigin: inventoryOrigin,
					logs,
					signal,
				})
				try {
					browserFixture.attach(worker.baseUrl)
					const api = piSessionHelpers({
						baseUrl: () => worker.baseUrl,
						agentId: () => "",
						environmentId: () => "",
					})
					const sdk = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: worker.baseUrl,
						apiKey: TEST_API_KEY,
					})
					const environment = await api.createResource("/v1/environments", {
						name: "Inventory workspace",
					})
					const vault = await api.createResource("/v1/vaults", { display_name: "Inventory Vault" })
					const token = (target: string) => ({
						type: "static_secret",
						scope: { match: "prefix", targets: [target] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: accountToken,
					})
					const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
						display_name: "Inventory account",
						auth: token(base),
					})
					const wrong = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
						display_name: "Other account",
						auth: token(inventoryOrigin + "/other"),
					})
					const finish = (session: string, turn: number) =>
						until(
							async () => {
								signal.throwIfAborted()
								const events = await api.listAllEvents(session)
								const opening = events.find(
									(event) => event.turn === turn && event.type === "session.status_running",
								)
								const terminal = events.find(
									(event) =>
										event.turn === turn &&
										event.type === "session.status_idle" &&
										event.stop_reason?.type === "end_turn",
								)
								return opening === undefined || terminal === undefined
									? undefined
									: events.filter((event) => event.seq >= opening.seq && event.seq <= terminal.seq)
							},
							`committed turn ${turn}`,
							45_000,
						)
					await withChrome(
						chrome,
						async (browser) => {
							const page = connectionControls(browser)
							const navigate = (path: string) =>
								browser.send("Page.navigate", { url: browserFixture.origin + path })
							const locationId = (resource: string) =>
								until(
									() =>
										browser.evaluate<string | undefined>(
											`location.pathname.startsWith(${JSON.stringify("/" + resource + "/")}) && !location.pathname.endsWith("/new") ? location.pathname.split("/")[2] : undefined`,
										),
									`saved ${resource}`,
								)
							const configure = async (version: number) => {
								await page.fill("#openapi-json", JSON.stringify(document(version)))
								await page.click("Preview operations")
								await page.text(`GET ${readEntry(version)}`)
								await page.text("id (path, required)")
								await page.text("POST /entries")
								await page.choose("-getEntry", "always_allow")
								await page.choose("-addEntry", "always_ask")
								expect(
									await browser.evaluate<string>(
										'document.querySelector("#openapi-policy-excludedEntry")?.value',
									),
								).toBe("excluded")
								await page.click("Use selected operations")
							}
							await navigate("/agents/new")
							await enterDashboardKey(browser, TEST_API_KEY)
							await page.click("Sign in")
							await page.fill("#agent-name", "Inventory Agent")
							await page.fill("#agent-model", "gpt-4o-mini")
							await page.click("Edit OpenAPI toolsets")
							await page.fill("#openapi-name", "inventory")
							await configure(1)
							expect(inventory.calls).toEqual([])
							await page.click("Create and test")
							await page.text("New session")
							const pinned = new URL(await browser.evaluate<string>("location.href"))
							const agent = pinned.searchParams.get("agent")
							assert.ok(agent)
							expect(pinned.searchParams.get("agent_version")).toBe("1")
							const versioned = async (version: number) => {
								const stored = await sdk.agents.retrieve(agent, { version })
								expect(stored.version).toBe(version)
								const toolset = stored.tools.find(({ type }) => type === "openapi_toolset")
								assert.ok(toolset?.type === "openapi_toolset")
								expect(toolset.operations).toHaveLength(2)
								expect(toolset.operations).toEqual(
									expect.arrayContaining([
										expect.objectContaining({
											name: "getEntry",
											method: "get",
											path: readEntry(version),
											parameters: [
												expect.objectContaining({ name: "id", in: "path", required: true }),
											],
											output_schema: expect.objectContaining(titleSchema),
										}),
										expect.objectContaining({
											name: "addEntry",
											method: "post",
											path: createEntry,
											body: {
												content_type: "application/json",
												required: true,
											},
										}),
									]),
								)
								expect(toolset.default_config?.permission_policy?.type).toBe("always_ask")
								expect(toolset.configs).toEqual([
									{ name: "getEntry", permission_policy: { type: "always_allow" } },
								])
								expect(JSON.stringify(stored)).not.toContain(accountToken)
								return toolset
							}
							const original = await versioned(1)
							const start = async (prompt: string) => {
								await page.choose("workspace-environment", environment.id)
								await page.click("Inventory Vault", "label")
								await page.choose("workspace-server-inventory", credential.id)
								await page.fill("#session-task", prompt)
								await page.click("Start session")
								return locationId("sessions")
							}
							const session = await start(asks.first)
							expect(JSON.stringify(await finish(session, 1))).toContain("v1 Seeded entry")
							phases.push("saved reviewed operations and read with the selected account")
							const ask = async (prompt: string) => {
								await page.fill('textarea[aria-label="Message"]', prompt)
								await page.click("Send")
							}
							await ask(asks.write)
							await page.click("Allow")
							expect(JSON.stringify(await finish(session, 2))).toContain("Entry queued")
							expect(inventory.entries.get("created")).toEqual({ title: asks.write })
							for (const [turn, prompt] of [asks.deny, asks.bad, asks.excluded].entries()) {
								await ask(prompt)
								if (prompt === asks.deny) {
									await page.click("Deny")
								}
								const events = await finish(session, turn + 3)
								expect(events.some((event) => event.type === "agent.message")).toBe(true)
							}
							expect(inventory.calls).toHaveLength(2)
							const outside = await api.apiJson("/v1/sessions", {
								method: "POST",
								body: {
									agent: { type: "agent", id: agent, version: 1 },
									environment_id: environment.id,
									vault_ids: [vault.id],
									mcp_server_credentials: [
										{ mcp_server_name: "inventory", credential_id: wrong.id },
									],
								},
							})
							expect(outside.status).toBe(400)
							expect(inventory.calls).toHaveLength(2)
							phases.push(
								"observed one write and zero denied, excluded, invalid or out-of-scope requests",
							)
							await page.click("Schedule this session", "a")
							await page.fill("#automation-message", asks.unattended)
							await page.click("On demand")
							await page.click("Create automation")
							const automation = await locationId("automations")
							await page.click("Run now")
							const unattended = await until(
								async () => {
									const runs = await sdk.automations.runs.list(automation)
									return (
										runs.data.find((run) => run.trigger.type === "manual")?.session_id ?? undefined
									)
								},
								"the unattended run Session",
								45_000,
							)
							expect(JSON.stringify(await finish(unattended, 1))).toContain(
								"needs a person's approval",
							)
							expect(inventory.calls).toHaveLength(2)
							await navigate(`/agents/${agent}`)
							await page.click("Edit")
							await page.click("Edit OpenAPI toolsets")
							await page.click("Review inventory")
							await page.text(`GET ${readEntry(1)}`)
							await configure(2)
							await page.click("Save and test")
							await page.text("New session")
							expect(
								new URL(await browser.evaluate<string>("location.href")).searchParams.get(
									"agent_version",
								),
							).toBe("2")
							await versioned(2)
							expect(await versioned(1)).toEqual(original)
							const latest = await start(asks.latest)
							expect(JSON.stringify(await finish(latest, 1))).toContain("v2 Seeded entry")
							await navigate(`/sessions/${session}`)
							await ask(asks.old)
							expect(JSON.stringify(await finish(session, 6))).toContain("v1 " + asks.write)
							expect(inventory.calls).toEqual([
								{
									method: "GET",
									target: base + "/v1/entries/seed",
									auth: `Bearer ${accountToken}`,
									body: "",
								},
								{
									method: "POST",
									target: base + createEntry,
									auth: `Bearer ${accountToken}`,
									body: JSON.stringify({ title: asks.write }),
								},
								{
									method: "GET",
									target: base + "/v2/entries/seed",
									auth: `Bearer ${accountToken}`,
									body: "",
								},
								{
									method: "GET",
									target: base + "/v1/entries/created",
									auth: `Bearer ${accountToken}`,
									body: "",
								},
							])
							phases.push("the latest Agent and the existing Session used their own saved paths")
						},
						{ arguments: browserFixture.browserArguments },
					)
				} finally {
					await worker.stop()
				}
			})
		} finally {
			await Promise.all([inventory.close(), git.close(), model.close()])
		}
	},
)
