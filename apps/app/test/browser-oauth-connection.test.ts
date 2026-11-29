import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "../../api/test/workerd/FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"connects an MCP server in Chrome, uses it in a native agent turn, refreshes automatically and refuses it after revocation",
	{
		timeout: 240_000,
		tags: ["acceptance", "browser-mcp-oauth"],
	},
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the native owner authorization journey")
		await withOAuthBrowser(async (fixture) => {
			const outputCounts = new Map<string, number>()
			const model = await startFakeOpenAIResponsesServer((request) => {
				const prompt = request.lastUserText
				const baseline = outputCounts.get(prompt)
				if (baseline === undefined) {
					outputCounts.set(prompt, request.toolOutputs.length)
				}
				if (baseline !== undefined && request.toolOutputs.length > baseline) {
					return { kind: "reply", text: request.toolOutputs.at(-1) ?? "No tool response" }
				}
				const echo = `await tools.mcp__connected__echo({text:${JSON.stringify(prompt)}})`
				return {
					kind: "tool_call",
					name: "codemode",
					arguments: {
						code:
							prompt === "first-connection"
								? `return JSON.stringify([${echo}, await tools.mcp__connected__leak({})])`
								: `return ${echo}`,
					},
				}
			})
			const git = await startFakeGitHubServer([])
			let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
			try {
				worker = await startAlchemyDev(model.baseUrl, git.baseUrl, undefined, {
					signal,
					fixture: {
						config: "apps/api/test/workerd/OAuthBrowser.stack.ts",
						stack: "OAuthBrowser",
						worker: "OAuthBrowserGateway",
					},
					oauthProviderUrl: fixture.providerUrl,
					viteAllowedHost: "dashboard.workspace.test",
				})
				fixture.attach(worker.baseUrl)
				const api = piSessionHelpers({
					baseUrl: () => worker?.baseUrl ?? "",
					agentId: () => "",
					environmentId: () => "",
				})
				const vault = await api.createResource<{ readonly id: string }>("/v1/vaults", {
					display_name: "Workspace tools",
				})
				await withChrome(
					chrome,
					async ({ send, evaluate, errors }, version) => {
						await send("Runtime.enable")
						await send("Log.enable")
						const failure = async (error: unknown) =>
							new Error(
								`Native owner flow failed: ${JSON.stringify({
									page: await evaluate<unknown>(
										"({path: location.pathname, body: document.body?.innerText, scripts: Array.from(document.scripts).map(script => ({src: script.src, type: script.type}))})",
									),
									errors,
									starts: fixture.starts,
									callbacks: fixture.callbacks,
									confirmations: fixture.confirmations,
									counts: fixture.provider.counts(),
									provider: fixture.provider.requests.map((request) => ({
										method: request.method,
										path: new URL(request.url).origin + new URL(request.url).pathname,
									})),
								})}`,
								{ cause: error },
							)
						const contains = async (text: string) => {
							try {
								return await until(
									() =>
										evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(text)})`),
									text,
								)
							} catch (error) {
								throw await failure(error)
							}
						}
						const click = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`Array.from(document.querySelectorAll('button')).some(button => { if(button.textContent.trim() !== ${JSON.stringify(text)} || button.disabled) return false; button.click(); return true })`,
									),
								text,
							)
						const fill = async (selector: string, value: string) => {
							await until(
								() =>
									evaluate<boolean>(
										`(() => { const field = document.querySelector(${JSON.stringify(selector)}); if(!field) return false; field.focus(); return true })()`,
									),
								selector,
							)
							await send("Input.insertText", { text: value })
						}
						await send("Page.navigate", { url: fixture.origin + "/vaults/" + vault.id })
						await contains("Sign in")
						await fill('input[name="key"]', TEST_API_KEY)
						await click("Sign in")
						await contains("Workspace tools")
						expect(
							errors.filter((error) => error.includes("Executing inline script violates")),
						).toEqual([])
						await click("Connect an MCP server")
						await fill(
							'input[placeholder="https://tools.example.com/mcp"]',
							fixture.provider.server,
						)
						await click("Continue to sign in")
						await contains("Allow access to tools")
						expect(await evaluate("location.origin")).toBe(fixture.provider.issuer)
						await click("Allow access")
						await until(
							() =>
								evaluate<boolean>(
									`location.pathname === ${JSON.stringify("/vaults/" + vault.id)} && document.body?.innerText.includes('Connected')`,
								),
							"the connected vault",
							45_000,
						).catch(async (error: unknown) => {
							throw await failure(error)
						})
						expect(fixture.callbacks).toEqual([{ session: false, attempt: true }])
						expect(fixture.confirmations).toEqual([{ session: true, origin: fixture.origin }])
						expect(fixture.provider.counts().exchanges).toBe(1)
						expect(await evaluate<string>("document.cookie")).not.toContain("checkfu_")
						expect(await evaluate<string>("location.search")).toBe("")
						expect(await evaluate<string>("document.documentElement.outerHTML")).not.toMatch(
							/private-(?:access|refresh|code)/u,
						)
						Object.assign(task.meta, {
							browserVersion: version,
							callbacks: fixture.callbacks,
							confirmations: fixture.confirmations,
						})
					},
					{ arguments: fixture.browserArguments },
				)
				const listed = await api.apiJson<{
					readonly data: ReadonlyArray<{ readonly id: string; readonly custody: string }>
				}>(`/v1/vaults/${vault.id}/credentials`)
				expect(listed.status).toBe(200)
				expect(listed.body.data).toHaveLength(1)
				const credential = listed.body.data[0]
				assert.ok(credential)
				expect(credential.custody).toBe("held")
				expect(JSON.stringify(listed.body)).not.toMatch(/private-(?:access|refresh|code)/u)
				const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
					name: "Connected tools",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "connected", url: fixture.provider.server }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "connected",
							default_config: { permission_policy: { type: "always_allow" } },
						},
					],
				})
				const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
					name: "Connected workspace",
				})
				const session = await api.createResource<{ readonly id: string }>("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
					mcp_server_credentials: [{ mcp_server_name: "connected", credential_id: credential.id }],
				})
				const first = await api.replyAfterTurn(session.id, "first-connection", 1)
				const instructions = JSON.stringify(model.requests[0]?.body.instructions)
				const unavailable = instructions?.indexOf("not available") ?? -1
				expect(
					first,
					JSON.stringify({
						counts: fixture.provider.counts(),
						tools: fixture.mcp.calls.map(({ tool }) => tool),
						reason:
							unavailable < 0
								? null
								: instructions?.slice(Math.max(0, unavailable - 100), unavailable + 800),
					}),
				).toContain("echo:first-connection")
				expect(first).toContain("[redacted]")
				const rotations = fixture.provider.counts().refreshes
				await delay(31_000, undefined, { signal })
				const second = await api.replyAfterTurn(session.id, "after-refresh", 2)
				expect(second).toContain("echo:after-refresh")
				expect(fixture.provider.counts().refreshes).toBeGreaterThan(rotations)
				expect(fixture.provider.counts().exchanges).toBe(1)
				expect(fixture.mcp.calls.map(({ tool }) => tool)).toEqual(["echo", "leak", "echo"])
				const revoked = await api.apiFetch(
					`/v1/vaults/${vault.id}/credentials/${credential.id}/archive`,
					{ method: "POST" },
				)
				expect([200, 202]).toContain(revoked.status)
				const networkBefore = fixture.provider.requests.length
				const last = await api.replyAfterTurn(session.id, "after-revocation", 3)
				expect(last).not.toContain("echo:after-revocation")
				expect(last).toMatch(/credential|archiv|unavailable|refused/iu)
				expect(fixture.provider.requests).toHaveLength(networkBefore)
				expect(fixture.mcp.calls.map(({ tool }) => tool)).toEqual(["echo", "leak", "echo"])
				const events = await api.listAllEvents(session.id)
				expect(
					JSON.stringify([events, model.requests.map((request) => request.body), worker.logs]),
				).not.toMatch(/private-(?:access|refresh|code)-/u)
				Object.assign(task.meta, {
					authorizationRequests: fixture.provider.counts(),
					mcpCalls: fixture.mcp.calls.length,
				})
			} finally {
				await worker?.stop()
				await model.close()
				await git.close()
			}
		})
	},
)
