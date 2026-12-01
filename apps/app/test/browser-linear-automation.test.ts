import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"sets up a Linear automation in Chrome and reads the triggering issue after OAuth expiry",
	{ tags: ["acceptance", "browser-linear-automation"], timeout: 420_000 },
	async ({ signal, task }) => {
		assert.ok(chrome, "Set CHROME_PATH for the Linear automation journey")
		const issue = { id: "f862037b-40f9-4ae2-a21e-8831092af26d", title: "Plan the release handoff" }
		const organization = "9e1777d1-f5f0-471b-a233-d2251ae76b32"
		const startingMessage = "Read the issue named in the incoming event and report its title."
		const rawDescription = "Only the source sent this private issue description."
		const modelKey = "browser-linear-model-fixture"
		const signingSecret = randomBytes(32).toString("hex")
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		const model = await startFakeOpenAIResponsesServer((request) => {
			if (request.toolOutputs.length > 0) {
				return { kind: "reply", text: request.toolOutputs.at(-1) ?? "Missing issue result" }
			}
			const id = request.lastUserText.match(/^Linear issue ID: ([0-9a-f-]+)$/mu)?.[1]
			if (id === undefined) {
				return { kind: "reply", text: "No incoming issue ID" }
			}
			return {
				kind: "tool_call",
				name: "codemode",
				arguments: {
					code: `return await tools.mcp__linear__get_issue({id:${JSON.stringify(id)}})`,
				},
			}
		})
		try {
			await withOAuthBrowser(
				async (fixture) => {
					fixture.attachModel(model.baseUrl)
					const worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
						canonicalOpenAI: true,
						oauthProviderUrl: fixture.providerUrl,
						logs,
						signal,
						fixture: {
							config: "apps/api/test/workerd/OAuthBrowser.stack.ts",
							stack: "OAuthBrowser",
							worker: "OAuthBrowserGateway",
							harness: true,
						},
					})
					try {
						fixture.attach(worker.baseUrl)
						const api = piSessionHelpers({
							baseUrl: () => worker.baseUrl,
							agentId: () => "",
							environmentId: () => "",
						})
						const vault = await api.createResource<{ readonly id: string }>("/v1/vaults", {
							display_name: "Issue tools",
						})
						const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
							name: "Issue reader",
							model: "gpt-4o-mini",
							mcp_servers: [{ type: "url", name: "linear", url: fixture.provider.server }],
							tools: [
								{
									type: "mcp_toolset",
									mcp_server_name: "linear",
									default_config: { permission_policy: { type: "always_allow" } },
								},
							],
						})
						await api.createResource("/v1/environments", { name: "Issue workspace" })
						await withChrome(
							chrome,
							async ({ evaluate, send }, version) => {
								Object.assign(task.meta, { browserVersion: version })
								const go = (path: string) => send("Page.navigate", { url: fixture.origin + path })
								const contains = (value: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.body?.innerText.includes(${JSON.stringify(value)})`,
											),
										value,
									)
								const click = (label: string, selector = "button") =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(element => {
								if (element.textContent.trim() !== ${JSON.stringify(label)} || element.disabled) return false;
								element.click();
								return true;
							})`),
										label,
									)
								const field = (selector: string) =>
									`document.querySelector(${JSON.stringify(selector)})`
								const fill = async (selector: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
								const input = ${field(selector)};
								if (!input || input.disabled) return false;
								input.focus();
								return true;
							})()`),
										selector,
									)
									await send("Input.insertText", { text: value })
								}
								const choose = (selector: string, value: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
							const select = ${field(selector)};
							const value = ${JSON.stringify(value)};
							if (!select || select.disabled || ![...select.options].some(option => option.value === value && !option.disabled)) return false;
							select.value = value;
							select.dispatchEvent(new Event("change", { bubbles: true }));
							return true;
						})()`),
										selector,
									)

								await go("/vaults")
								await contains("Sign in")
								await fill('input[name="key"]', TEST_API_KEY)
								await click("Sign in")
								await fill("#provider-credential-name", "Issue model key")
								await fill("#provider-credential-key", modelKey)
								await click("Add credential")
								await contains("Issue model key")
								const keys = await api.apiJson<{
									readonly data: ReadonlyArray<{ readonly id: string }>
								}>("/v1/provider_credentials")
								const [key] = keys.body.data
								assert.ok(key)
								await go(`/agents/${agent.id}`)
								await click("Edit")
								await choose("#agent-model-credential", key.id)
								await click("Save new version")
								await api.pollResourceReady<{
									readonly model: { readonly provider_credential_id?: string }
								}>(
									`/v1/agents/${agent.id}`,
									(saved) => saved.model.provider_credential_id === key.id,
								)

								await go(`/vaults/${vault.id}`)
								await click("Connect an MCP server")
								await fill(
									'input[placeholder="https://tools.example.com/mcp"]',
									fixture.provider.server,
								)
								await click("Continue to sign in")
								await click("Allow access")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify(`/vaults/${vault.id}`)} && document.body?.innerText.includes("Connected")`,
										),
									"the connected vault",
									45_000,
								)
								const credentials = await api.apiJson<{
									readonly data: ReadonlyArray<{ readonly id: string }>
								}>(`/v1/vaults/${vault.id}/credentials`)
								const [credential] = credentials.body.data
								assert.ok(credential)
								const expires = fixture.provider.accessExpiresAt()
								assert.ok(expires)

								await go("/automations/new?source=linear")
								await fill("#automation-name", "Read changed issue")
								await fill("#automation-message", startingMessage)
								await click("Resources and credentials")
								await click("Issue tools", "label")
								await choose("#workspace-server-linear", credential.id)
								await click("Create and continue")
								const automation = await until(
									() =>
										evaluate<string | null>(
											'location.pathname === "/integrations" ? new URL(location.href).searchParams.get("automation") : null',
										),
									"the new automation in the endpoint form",
									45_000,
								)
								await fill("#incoming-organization_id", organization)
								await click("Create endpoint")
								await contains("Linear endpoint created")
								await fill('input[name="signing_secret"]', signingSecret)
								await click("Save secret")
								await contains("Replace signing secret")
								const endpoints = await api.apiJson<{
									readonly data: ReadonlyArray<{ readonly path: string }>
								}>("/v1/inbound_bindings")
								const [endpoint] = endpoints.body.data
								assert.ok(endpoint)

								await expect
									.poll(() => Date.now(), { timeout: 40_000 })
									.toBeGreaterThanOrEqual(expires)
								expect(fixture.provider.counts()).toEqual({ exchanges: 1, refreshes: 0 })
								const body = JSON.stringify({
									type: "Issue",
									action: "create",
									organizationId: organization,
									webhookTimestamp: Date.now(),
									data: { id: issue.id, description: rawDescription },
								})
								const deliver = (payload: string) =>
									fetch(worker.baseUrl + endpoint.path, {
										method: "POST",
										body: payload,
										signal,
										headers: {
											"linear-signature": createHmac("sha256", signingSecret)
												.update(body)
												.digest("hex"),
										},
									})
								expect((await deliver(body + " ")).status).toBe(401)
								const [first, replay] = await Promise.all([deliver(body), deliver(body)])
								expect(first.status, await first.clone().text()).toBe(200)
								expect(replay.status).toBe(200)
								const receipt = (await first.json()) as {
									readonly session_id: string
									readonly run_id: string
								}
								expect(await replay.json()).toEqual(receipt)
								await api.waitForSession(
									receipt.session_id,
									(state) => state.status === "idle" && state.turn === 1,
									45_000,
									signal,
								)
								await go(`/sessions/${receipt.session_id}`)
								await contains(issue.title)
								expect(fixture.provider.counts()).toEqual({ exchanges: 1, refreshes: 1 })
								expect(fixture.mcp.calls).toMatchObject([
									{ tool: "get_issue", arguments: { id: issue.id } },
								])
								const runs = await api.apiJson<{
									readonly data: ReadonlyArray<{ readonly id: string }>
								}>(`/v1/automations/${automation}/runs`)
								expect(runs.body.data.map(({ id }) => id)).toEqual([receipt.run_id])
								expect(model.requests[0]?.authorization).toBe(`Bearer ${modelKey}`)
								expect(model.requests[0]?.lastUserText).toContain(startingMessage)
								expect(model.requests[0]?.lastUserText).toContain("Issue.create")
								expect(
									model.requests.map((request) => request.lastUserText).join("\n"),
								).not.toContain(rawDescription)
								expect(JSON.stringify(await api.listAllEvents(receipt.session_id))).not.toContain(
									rawDescription,
								)
							},
							{ arguments: fixture.browserArguments },
						)
					} finally {
						await worker.stop()
					}
				},
				{ issue },
			)
		} finally {
			await model.close()
		}
	},
)
