import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "../../api/test/workerd/CodingClients.ts"
import type { CodingDriver } from "../../api/test/workerd/CodingJourney.ts"
import { startFakeGitHubServer } from "../../api/test/workerd/FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, stripAnsi, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

type Browser = Parameters<Parameters<typeof withChrome>[1]>[0]

const browserControls = ({ send, evaluate }: Pick<Browser, "send" | "evaluate">) => {
	const click = (text: string, tag: "button" | "a" = "button", within = "body") =>
		until(
			() =>
				evaluate<boolean>(
					`Array.from(document.querySelectorAll(${JSON.stringify(within + " " + tag)})).some(control => { if(control.textContent.trim() !== ${JSON.stringify(text)} || control.disabled) return false; control.click(); return true })`,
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
	return { click, fill }
}

it.skipIf(!required && !chrome)(
	"connects an MCP server and starts a tool-using session in Chrome, refreshes automatically and refuses it after revocation",
	{
		// Cold harness Worker startup takes 1.5 to 3 minutes on a CI runner and the scheduled
		// run waits up to 105 seconds for its minute boundary, so 240 seconds left no headroom.
		timeout: 420_000,
		tags: [
			"acceptance",
			"browser-mcp-oauth",
			"oauth-client-bindings",
			"oauth-authored-automation",
			"browser-oauth-revokes-credential",
		],
	},
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the native owner authorization journey")
		const phases: Array<{ readonly phase: string; readonly at: number }> = []
		const logs: Array<string> = []
		const progress = (phase: string) => phases.push({ phase, at: Date.now() })
		Object.assign(task.meta, { phases, workerLogs: logs })
		progress("start native Workers")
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
				Object.assign(task.meta, { workerLogs: worker.logs })
				const api = piSessionHelpers({
					baseUrl: () => worker?.baseUrl ?? "",
					agentId: () => "",
					environmentId: () => "",
				})
				const vault = await api.createResource<{ readonly id: string }>("/v1/vaults", {
					display_name: "Workspace tools",
				})
				const { credential, agent, environment, bindings, session } = await withChrome(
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
						const { click, fill } = browserControls({ send, evaluate })
						const choose = (label: string, value: string) =>
							until(
								() =>
									evaluate<boolean>(`(() => {
										const control = [...document.querySelectorAll("label")]
											.find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control;
										const value = ${JSON.stringify(value)};
										if (!control || control.disabled || ![...control.options].some(option => option.value === value && !option.disabled)) return false;
										control.value = value;
										control.dispatchEvent(new Event("change", { bubbles: true }));
										return true;
									})()`),
								label,
							)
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
						progress("owner authorization completed")
						const listed = await api.apiJson<{
							readonly data: ReadonlyArray<{ readonly id: string; readonly custody: string }>
						}>(`/v1/vaults/${vault.id}/credentials`)
						expect(listed.status).toBe(200)
						expect(listed.body.data).toHaveLength(1)
						const credential = listed.body.data[0]
						assert.ok(credential)
						expect(credential.custody).toBe("held")
						expect(JSON.stringify(listed.body)).not.toMatch(/private-(?:access|refresh|code)/u)
						const agentName = "Connected tools"
						const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
							name: agentName,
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
						const environment = await api.createResource<{ readonly id: string }>(
							"/v1/environments",
							{
								name: "Connected workspace",
							},
						)
						const bindings = {
							mcp_server_credentials: [
								{ mcp_server_name: "connected", credential_id: credential.id },
							],
						}
						const agentPath = "/agents/" + agent.id
						await send("Page.navigate", { url: fixture.origin + agentPath })
						await until(
							() =>
								evaluate<boolean>(`location.pathname === ${JSON.stringify(agentPath)} &&
									document.querySelector("h1")?.textContent.trim() === ${JSON.stringify(agentName)}`),
							"the saved agent page after authorization",
							45_000,
						).catch(async (error: unknown) => {
							throw await failure(error)
						})
						await click("Start session", "a").catch(async (error: unknown) => {
							throw await failure(error)
						})
						await fill(
							'textarea[placeholder="Describe what you want the agent to do"]',
							"first-connection",
						)
						await choose("Environment", environment.id)
						await until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll("label")].some(label => {
									if (label.textContent.trim() !== "Workspace tools" || !label.control) return false;
									if (!label.control.checked) label.control.click();
									return label.control.checked;
								})`),
							"the connected credential vault",
						)
						await choose("Credential for connected", credential.id)
						await click("Start session")
						const id = await until(async () => {
							const path = await evaluate<string>("location.pathname")
							return path.startsWith("/sessions/sess_") ? path.split("/").at(-1) : undefined
						}, "the created session")
						await contains("echo:first-connection")
						await api.waitForSession(id, (state) => state.status === "idle" && state.turn === 1)
						const renderedToolResult = await until(
							() =>
								evaluate<string | null>(`(() => {
									const summary = [...document.querySelectorAll("details > summary")]
										.find(control => control.firstElementChild?.textContent === "codemode");
									const row = summary?.parentElement;
									if (!(row instanceof HTMLDetailsElement)) return null;
									if (!row.open) {
										summary.click();
										return null;
									}
									const result = [...row.querySelectorAll("p")]
										.find(label => label.textContent === "Result")?.nextElementSibling;
									return result?.matches("pre") ? result.textContent : null;
								})()`),
							"the connected tool result in the transcript",
						)
						const events = await api.listAllEvents(id)
						const call = events.find(
							({ type, name }) => type === "agent.tool_use" && name === "codemode",
						)
						assert.ok(call?.tool_use_id)
						const result = events.find(
							({ type, tool_use_id }) =>
								type === "agent.tool_result" && tool_use_id === call.tool_use_id,
						)
						expect(result?.is_error).toBe(false)
						expect(renderedToolResult).toContain("echo:first-connection")
						expect(renderedToolResult).toBe(result?.content?.map(({ text }) => text).join(""))
						expect(await api.apiJson(`/v1/sessions/${id}`)).toMatchObject({
							status: 200,
							body: {
								agent: { id: agent.id, version: 1 },
								environment_id: environment.id,
								...bindings,
							},
						})
						return { credential, agent, environment, bindings, session: { id } }
					},
					{ arguments: fixture.browserArguments },
				)
				const agentReplies = async () =>
					(await api.listAllEvents(session.id)).filter(({ type }) => type === "agent.message")
				await expect.poll(async () => (await agentReplies()).length, { timeout: 10_000 }).toBe(1)
				const first = (await agentReplies())[0]?.content?.[0]?.text ?? ""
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
				progress("first native tool turn completed")
				const installed = await installCodingClients()
				progress("candidate packages installed")
				Object.assign(task.meta, {
					packages: installed.evidence,
					candidateIntegrity: installed.candidateIntegrity,
				})
				let mcp: Awaited<ReturnType<typeof codingMcpClient>> | undefined
				try {
					const clients = await installed.connect(
						worker.baseUrl,
						agent.id,
						environment.id,
						signal,
						bindings,
					)
					const mcpUrl = stripAnsi(worker.logs.join("")).match(
						/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
					)?.[1]
					assert.ok(mcpUrl, "The native management MCP Worker must be running")
					mcp = await codingMcpClient(
						`${mcpUrl}/mcp`,
						worker.baseUrl,
						agent.id,
						environment.id,
						bindings,
					)
					const sessions: Array<{ surface: string; driver: CodingDriver; id: string }> = []
					for (const [surface, driver] of Object.entries({
						sdk: clients.sdk,
						cli: clients.cli,
						yaml: clients.yaml,
						mcp: mcp.driver,
					})) {
						const created = await driver.create([])
						sessions.push({ surface, driver, id: created.id })
					}
					const replies = async (turn: number, phase: string) => {
						const results = []
						for (const connected of sessions) {
							progress(`${connected.surface}: ${phase}`)
							const prompt = `${connected.surface}-${phase}`
							await connected.driver.send(connected.id, prompt)
							await api.waitForSession(
								connected.id,
								(state) => state.status === "idle" && state.turn === turn,
								30_000,
								signal,
							)
							await expect
								.poll(
									async () =>
										(await api.listAllEvents(connected.id)).filter(
											(event) => event.type === "agent.message",
										).length,
									{ timeout: 10_000 },
								)
								.toBe(turn)
							const events = await api.listAllEvents(connected.id)
							const text =
								events.filter((event) => event.type === "agent.message").at(-1)?.content?.[0]
									?.text ?? ""
							expect(JSON.stringify(events)).not.toMatch(/private-(?:access|refresh|code)-/u)
							results.push({ prompt, text })
						}
						return results
					}
					for (const { prompt, text } of await replies(1, "connected")) {
						expect(text).toContain(`echo:${prompt}`)
					}
					const scheduledAt = Math.ceil((Date.now() + 45_000) / 60_000) * 60_000
					const scheduledTime = new Date(scheduledAt).toISOString()
					const rotations = fixture.provider.counts().refreshes
					const automation = await clients.applyAutomation({
						name: "Connected tools automation",
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "scheduled-after-expiry" }],
							},
						],
						schedule: {
							type: "cron",
							expression: `${new Date(scheduledAt).getUTCMinutes()} * * * *`,
							timezone: "UTC",
						},
						...bindings,
					})
					progress("wait for scheduled automation after token expiry")
					type ScheduledRun = {
						readonly session_id: string | null
						readonly trigger: { readonly type: string; readonly scheduled_at?: string }
					}
					const scheduledRuns = async () =>
						(
							await api.apiJson<{ readonly data: ReadonlyArray<ScheduledRun> }>(
								`/v1/automations/${automation.id}/runs`,
							)
						).body.data
					await expect
						.poll(async () => (await scheduledRuns()).length, {
							timeout: Math.max(30_000, scheduledAt - Date.now() + 30_000),
						})
						.toBe(1)
					const run = (await scheduledRuns())[0]
					assert.ok(run)
					expect(run.trigger).toEqual({ type: "schedule", scheduled_at: scheduledTime })
					assert.ok(run.session_id)
					const automationSessionId = run.session_id
					await api.waitForSession(
						automationSessionId,
						(state) => state.status === "idle" && state.turn === 1,
						30_000,
						signal,
					)
					await expect
						.poll(async () => JSON.stringify(await api.listAllEvents(automationSessionId)), {
							timeout: 10_000,
						})
						.toContain("echo:scheduled-after-expiry")
					expect(fixture.provider.counts().refreshes).toBeGreaterThan(rotations)
					await automation.archive()
					const expectedTools = ["echo", "leak", ...Array.from({ length: 10 }, () => "echo")]
					const networkBefore = await withChrome(
						chrome,
						async ({ send, evaluate }) => {
							const { click, fill } = browserControls({ send, evaluate })
							const sessionUrl = fixture.origin + "/sessions/" + session.id
							const visible = (text: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.querySelector("main")?.innerText.includes(${JSON.stringify(text)}) === true`,
										),
									text,
								)
							const sendTask = async (prompt: string, turn: number) => {
								await fill('textarea[aria-label="Message"]', prompt)
								await click("Send")
								await api.waitForSession(
									session.id,
									(state) => state.status === "idle" && state.turn === turn,
									30_000,
									signal,
								)
								const recent = await until(async () => {
									const replies = await agentReplies()
									return replies.length === turn ? replies.at(-1)?.content?.[0]?.text : undefined
								}, `the agent reply for turn ${turn}`)
								await visible(recent)
								return recent
							}

							progress("use the refreshed credential from Chrome")
							await send("Page.navigate", { url: sessionUrl })
							await fill('input[name="key"]', TEST_API_KEY)
							await click("Sign in")
							expect(await sendTask("after-refresh", 2)).toContain("echo:after-refresh")
							expect(fixture.provider.counts().refreshes).toBeGreaterThan(rotations)
							expect(fixture.provider.counts().exchanges).toBe(1)
							for (const { prompt, text } of await replies(2, "refreshed")) {
								expect(text).toContain(`echo:${prompt}`)
							}
							expect(fixture.mcp.calls.map(({ tool }) => tool)).toEqual(expectedTools)

							progress("check and reconnect an expired OAuth account")
							const vaultUrl = fixture.origin + "/vaults/" + vault.id
							const expiry = fixture.provider.accessExpiresAt()
							assert.ok(expiry)
							fixture.provider.invalidateRefresh()
							await send("Page.navigate", { url: vaultUrl })
							await click("Check connection", "button", "#vault-credentials")
							await until(() => Date.now() >= expiry, "the provider’s token expiry", 35_000)
							const listsBeforeCheck = fixture.mcp.lists.length
							const refreshesBeforeCheck = fixture.provider.counts().refreshes
							await click("List tools", "button", "#vault-connection-check")
							await visible("Reconnect this account in its Vault, then refresh the tools.")
							expect(fixture.provider.counts().refreshes).toBe(refreshesBeforeCheck + 1)
							expect(fixture.mcp.lists).toHaveLength(listsBeforeCheck)
							const accountHref = `#vault-credential-${credential.id}`
							await click("Open account in Vault", "a", "#vault-connection-check")
							await until(
								() => evaluate<boolean>(`location.hash === ${JSON.stringify(accountHref)}`),
								"the checked account’s Vault row",
							)
							const row = `tr:has(${accountHref})`
							await click("Reconnect", "button", row)
							await click("Continue to sign in", "button", row)
							await click("Allow access")
							await visible("Connected")
							expect(fixture.provider.counts().exchanges).toBe(2)
							await click("Check connection", "button", row)
							await click("List tools", "button", "#vault-connection-check")
							await visible("2 tools")
							expect(fixture.mcp.lists).toHaveLength(listsBeforeCheck + 1)
							expect(fixture.mcp.calls.map(({ tool }) => tool)).toEqual(expectedTools)
							progress("archive the credential from Chrome")
							await click("Archive", "button", row)
							await visible("Archived")
							await until(async () => {
								const details = await api.apiJson<{ readonly archived_at: string | null }>(
									`/v1/vaults/${vault.id}/credentials/${credential.id}`,
								)
								expect(details.status).toBe(200)
								return typeof details.body.archived_at === "string"
							}, "the archived credential receipt")
							const requestsBefore = fixture.provider.requests.length

							await send("Page.navigate", { url: sessionUrl })
							const last = await sendTask("after-revocation", 3)
							expect(last).not.toContain("echo:after-revocation")
							expect(last).toMatch(/credential|archiv|unavailable|refused/iu)
							expect(fixture.provider.requests).toHaveLength(requestsBefore)
							return requestsBefore
						},
						{ arguments: fixture.browserArguments },
					)
					const apiReply = await api.replyAfterTurn(session.id, "api-after-revocation", 4)
					await expect.poll(async () => (await agentReplies()).length).toBe(4)
					expect(apiReply).not.toContain("echo:api-after-revocation")
					expect(apiReply).toMatch(/credential|archiv|unavailable|refused/iu)
					for (const { prompt, text } of await replies(3, "revoked")) {
						expect(text).not.toContain(`echo:${prompt}`)
						expect(text).toMatch(/credential|archiv|unavailable|refused/iu)
					}
					expect(fixture.provider.requests).toHaveLength(networkBefore)
					expect(fixture.mcp.calls.map(({ tool }) => tool)).toEqual(expectedTools)
					for (const connected of sessions) {
						await connected.driver.archive(connected.id)
					}
					const events = await api.listAllEvents(session.id)
					expect(
						JSON.stringify([events, model.requests.map((request) => request.body), worker.logs]),
					).not.toMatch(/private-(?:access|refresh|code)-/u)
					Object.assign(task.meta, {
						authorizationRequests: fixture.provider.counts(),
						scheduledTrigger: run.trigger,
						mcpCalls: fixture.mcp.calls.length,
						packages: installed.evidence,
						candidateIntegrity: installed.candidateIntegrity,
						connectedClients: sessions.map(({ surface }) => surface),
					})
				} finally {
					await mcp?.close()
					await installed.close()
				}
			} finally {
				await worker?.stop()
				await model.close()
				await git.close()
			}
		})
	},
)
