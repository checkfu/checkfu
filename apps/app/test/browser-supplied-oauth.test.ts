import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"guides recovery of an API-supplied OAuth credential and lists tools after its tokens are replaced",
	{ tags: ["acceptance"], timeout: 240_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const expiredToken = crypto.randomUUID()
		const replacement = crypto.randomUUID()
		await withOAuthBrowser(
			async (fixture) => {
				let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
				try {
					worker = await startAlchemyDev(fixture.providerUrl, fixture.providerUrl, undefined, {
						signal,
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
					const vault = await api.createResource<{ readonly id: string }>("/v1/vaults", {
						display_name: "Workspace accounts",
					})
					const collection = `/v1/vaults/${vault.id}/credentials`
					const account = await api.createResource<{ readonly id: string }>(collection, {
						display_name: "Imported workspace account",
						auth: {
							type: "mcp_oauth",
							mcp_server_url: fixture.provider.server,
							access_token: expiredToken,
							expires_at: new Date(Date.now() - 60_000).toISOString(),
						},
					})
					const staticCredential = await api.createResource<{ readonly id: string }>(collection, {
						display_name: "Static workspace account",
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: [new URL("/other", fixture.provider.server).href] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: crypto.randomUUID(),
						},
					})
					const credentialPath = `${collection}/${account.id}`
					await withChrome(
						chrome,
						async (browser) => {
							const { send, evaluate } = browser
							const { click, text, link } = connectionControls(browser)
							const labels = (id: string) =>
								evaluate<ReadonlyArray<string>>(
									`Array.from(document.getElementById(${JSON.stringify(
										`vault-credential-${id}`,
									)})?.closest("tr")?.querySelectorAll("button") ?? [], (button) => button.textContent.trim())`,
								)
							await send("Page.navigate", { url: `${fixture.origin}/vaults/${vault.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await text("Managed through the Vault API")
							const actions = await labels(account.id)
							expect(actions).not.toContain("Replace token")
							expect(actions).not.toContain("Reconnect")
							expect(actions).not.toContain("Connect with OAuth")
							expect(await labels(staticCredential.id)).toContain("Replace token")
							await click("Check connection for Imported workspace account")
							await click("List tools")
							await text(
								"Update this account’s OAuth tokens through the Vault API, then refresh the tools.",
							)
							expect(new URL(await link("Open account in Vault")).hash).toBe(
								`#vault-credential-${account.id}`,
							)
							expect(fixture.mcp.lists).toHaveLength(0)

							const updated = await api.apiJson<{ readonly id: string }>(credentialPath, {
								method: "POST",
								body: { auth: { type: "mcp_oauth", access_token: replacement } },
							})
							expect(updated.status).toBe(200)
							expect(updated.body.id).toBe(account.id)
							expect(JSON.stringify(updated.body)).not.toContain(replacement)
							await click("Refresh tools")
							await text("2 tools")
							expect(fixture.mcp.lists).toEqual([replacement])
							expect(await evaluate<string>("document.body.innerText")).not.toContain(replacement)
							await send("Page.reload")
							await text("Connected · Managed through the Vault API")
							expect(fixture.starts).toHaveLength(0)
						},
						{ arguments: fixture.browserArguments },
					)
				} finally {
					await worker?.stop()
				}
			},
			{ staticAccounts: { withTools: replacement, withoutTools: "unused-fixture-account" } },
		)
	},
)
