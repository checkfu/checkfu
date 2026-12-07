import assert from "node:assert/strict"
import { connectors } from "@checkfu/integrations/connectors"
import { expect, it } from "vitest"
import { hasMcpBearer, hasMcpOAuth, mcpConnectors } from "../src/mcp-connectors.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const presets = [
	{ id: "github", auth: "bearer" },
	{ id: "linear", auth: "bearer" },
	{ id: "linear", auth: "oauth" },
	{ id: "notion", auth: "oauth" },
] as const

it("covers every advertised MCP connector authorization mode", () => {
	expect(presets.map(({ id, auth }) => `${id}/${auth}`).sort()).toEqual(
		mcpConnectors
			.flatMap(([id, connector]) => [
				...(hasMcpBearer(connector) ? [`${id}/bearer`] : []),
				...(hasMcpOAuth(connector) ? [`${id}/oauth`] : []),
			])
			.sort(),
	)
})

it.skipIf(!required && !chrome).for(presets)(
	"sets up $id with $auth in the catalog and reads through the selected account",
	{ tags: ["acceptance"], timeout: 180_000 },
	async ({ id, auth }, { signal, task }) => {
		assert.ok(chrome, "Set CHROME_PATH for the catalog preset journey")
		const { name, mcp } = connectors[id]
		const server = mcp.url
		const token = crypto.randomUUID()
		const record = `${name} synthetic account record`
		const tool = `read_${id}_${auth}`
		const resourceId = "sample"
		const logs: Array<string> = []
		await withOAuthBrowser(
			async (fixture) => {
				const model = await startFakeOpenAIResponsesServer(({ toolOutputs }) =>
					toolOutputs.length === 0
						? {
								kind: "tool_call",
								name: "codemode",
								arguments: {
									code: `return await tools.mcp__${id}__${tool}({id:${JSON.stringify(resourceId)}})`,
								},
							}
						: { kind: "reply", text: toolOutputs.at(-1) ?? "No result" },
				)
				let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
				try {
					worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
						signal,
						logs,
						fixture: {
							config: "apps/api/test/workerd/OAuthBrowser.stack.ts",
							stack: "OAuthBrowser",
							worker: "OAuthBrowserGateway",
							harness: true,
						},
						oauthProviderUrl: fixture.providerUrl,
					})
					fixture.attach(worker.baseUrl)
					const api = piSessionHelpers({
						baseUrl: () => worker?.baseUrl ?? "",
						agentId: () => "",
						environmentId: () => "",
					})
					const vault = await api.createResource("/v1/vaults", {
						display_name: "Preset test Vault",
					})
					const environment = await api.createResource("/v1/environments", {
						name: "Preset test Environment",
					})
					await withChrome(
						chrome,
						async (browser) => {
							const page = connectionControls(browser)
							await browser.send("Page.navigate", {
								url: fixture.origin + "/integrations?view=catalog",
							})
							await enterDashboardKey(browser, TEST_API_KEY)
							await page.click("Sign in")
							await page.click(`Choose a vault for ${name} MCP`, "a")
							await page.click("Preset test Vault", "a")
							const selected =
								auth === "oauth" ? 'select[id^="oauth-"][id$="-connector"]' : "#vault-new-connector"
							await until(
								() =>
									browser.evaluate<boolean>(
										`document.querySelector(${JSON.stringify(selected)})?.value === ${JSON.stringify(id)}`,
									),
								"the preset connector",
							)
							const serverField =
								auth === "oauth" ? 'input[id^="oauth-"][id$="-server"]' : "#vault-new-server"
							await until(
								() =>
									browser.evaluate<boolean>(
										`document.querySelector(${JSON.stringify(serverField)})?.value === ${JSON.stringify(server)}`,
									),
								"the exact preset URL",
							)
							const account = `${name} ${auth} account`
							if (auth === "oauth") {
								await page.fill('input[id^="oauth-"][id$="-name"]', account)
								await page.click("Continue to sign in")
								await page.text("Allow access to tools")
								const authorize = new URL(await browser.evaluate<string>("location.href"))
								expect(authorize.searchParams.get("resource")).toBe(server)
								if (id === "linear") {
									expect(authorize.searchParams.get("scope")?.split(" ")).toContain("read")
								}
								await page.click("Allow access")
							} else {
								await page.fill("#vault-new-name", account)
								await page.fill("#vault-new-token", token)
								await page.click("Save credential")
							}
							const credential = await until(async () => {
								const read = await api.apiJson<{
									readonly data: ReadonlyArray<{
										readonly id: string
										readonly display_name: string
										readonly custody: string
									}>
								}>(`/v1/vaults/${vault.id}/credentials`)
								return read.body.data.find(
									(entry) => entry.display_name === account && entry.custody === "held",
								)
							}, "the held credential")
							const held = await api.pollResourceReady<{
								readonly auth: unknown
							}>(`/v1/vaults/${vault.id}/credentials/${credential.id}`)
							if (auth === "oauth") {
								expect(held.auth).toMatchObject({ type: "mcp_oauth", mcp_server_url: server })
								expect(JSON.stringify(held.auth)).not.toMatch(/access_token|refresh_token|secret/u)
							} else {
								expect(held.auth).toEqual({
									type: "static_secret",
									scope: { match: "exact", targets: [server] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								})
							}
							await page.click(`Use ${account} with an Agent`)
							await page.click("Create a new Agent", "a")
							await page.text(`Test account · Preset test Vault · ${account}`)
							await page.fill("#agent-name", `${name} reader`)
							await page.fill("#agent-model", "gpt-4o-mini")
							await page.choose("-permission", "always_allow")
							expect(fixture.mcp.calls).toEqual([])
							await page.click("Create and test")
							await page.text("New session")
							const search = new URL(await browser.evaluate<string>("location.href")).searchParams
							const agentId = search.get("agent")
							assert.ok(agentId)
							expect(search.get("agent_version")).toBe("1")
							expect(JSON.parse(search.get("mcp_accounts") ?? "null")).toEqual([
								{ server: id, vault_id: vault.id, credential_id: credential.id },
							])
							await page.choose("workspace-environment", environment.id)
							await page.fill("#session-task", `Read the ${name} test record`)
							await page.click("Start session")
							const session = await until(
								() =>
									browser.evaluate<string | undefined>(
										String.raw`location.pathname.match(/^\/sessions\/(sess_[^/]+)$/u)?.[1]`,
									),
								"the created Session",
							)
							await page.text(record)
							await api.waitForSession(
								session,
								(state) => state.status === "idle" && state.turn === 1,
								30_000,
								signal,
							)
							expect((await api.apiJson("/v1/sessions/" + session)).body).toMatchObject({
								agent: { id: agentId, version: 1 },
								environment_id: environment.id,
								mcp_server_credentials: [{ mcp_server_name: id, credential_id: credential.id }],
							})
							expect(fixture.mcp.calls).toEqual([
								expect.objectContaining({
									tool,
									arguments: { id: resourceId },
									token: auth === "oauth" ? expect.stringMatching(/^private-access-/u) : token,
								}),
							])
							expect(fixture.provider.counts().exchanges).toBe(auth === "oauth" ? 1 : 0)
						},
						{ arguments: fixture.browserArguments },
					)
				} finally {
					try {
						await worker?.stop()
					} finally {
						await model.close()
					}
				}
			},
			{
				resource: server,
				...(id === "linear" && auth === "oauth" ? { toolScope: "read" } : {}),
				readIssue: async (value) => (value === resourceId ? record : undefined),
				readIssueTool: tool,
				...(auth === "bearer"
					? { staticAccounts: { withTools: token, withoutTools: crypto.randomUUID() } }
					: {}),
			},
		)
	},
)
