import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { AutomationGraph } from "@checkfu/sdk/Schemas"
import { Redacted, Schema } from "effect"
import { expect, it } from "vitest"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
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
							token: Redacted.make(token),
						},
					})
					const prefixCredential = await client.vaults.credentials.create(vault.id, {
						display_name: "Shared order credential",
						auth: {
							type: "static_secret",
							scope: { match: "prefix", targets: [fixture.provider.server] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: Redacted.make(crypto.randomUUID()),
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
							await click("Use echo")
							await fill("#workflow-mcp-add-arguments", "[]")
							await text("Enter a JSON object for the tool arguments.")
							await fill("#workflow-mcp-add-arguments", '{"text":"{{trigger.body.order}}"}')
							await click("Insert step")
							expect(fixture.mcp.lists.slice(listsBefore)).not.toEqual([])
							expect(
								fixture.mcp.lists.slice(listsBefore).every((observed) => observed === token),
							).toBe(true)
							expect(fixture.mcp.calls).toEqual([])
							await selectStep("done")
							await fill("#workflow-done-result", "{{nodes.tool_1.output.0.text}}")
							await fill("#workflow-sample", '{"order":"A-19"}')
							const listsBeforePreview = fixture.mcp.lists.length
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
							await click("Edit workflow")
							await expect
								.poll(async () => (await retrieve()).revision)
								.toBe(automation.revision + 1)
							await selectStep("tool_1")
							await fill("#workflow-tool_1-arguments", '{"text":"Order {{trigger.body.order}}"}')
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
						},
						{ arguments: fixture.browserArguments },
					)
					const saved = await retrieve()
					expect(saved.nodes?.["tool_1"]).toMatchObject({
						type: "tool",
						target: { type: "mcp", url: fixture.provider.server, name: "echo" },
						vault_id: vault.id,
						credential_id: credential.id,
						arguments: { text: "Order {{trigger.body.order}}" },
						then: { out: "done" },
					})
					const graph = Schema.decodeSync(AutomationGraph)({
						start: saved.start,
						nodes: saved.nodes,
					})
					const preview = await client.automations.test({
						...graph,
						trigger: { body: { order: "A-19" } },
					})
					expect(preview.action).toEqual({
						type: "tool",
						node: "tool_1",
						name: "echo",
						arguments: { text: "Order A-19" },
					})
					expect(JSON.stringify(preview)).not.toContain(token)
					expect(fixture.mcp.calls).toEqual([])
					const run = await client.automations.runWithInput(automation.id, {
						input: { order: "A-19" },
					})
					await expect
						.poll(() => client.automationRuns.retrieve(run.id), { timeout: 20_000 })
						.toMatchObject({
							status: "succeeded",
							result: "echo:Order A-19",
							steps: [{ node: "route" }, { node: "tool_1", exit: "out" }, { node: "done" }],
						})
					expect(fixture.mcp.calls).toMatchObject([
						{ tool: "echo", arguments: { text: "Order A-19" }, token },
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
