import assert from "node:assert/strict"
import type { CreateSessionBody } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "../../api/test/workerd/FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { startGitHubEmulator } from "../../api/test/workerd/GitHubEmulator.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"checks scoped accounts and a public catalog, saves a discovered rule and reads an issue in a Session",
	{ timeout: 420_000, tags: ["acceptance", "agent-mcp-account-preview-ui"] },
	async ({ signal, task }) => {
		assert.ok(chrome, "Set CHROME_PATH for the account tool preview journey")
		const staticAccounts = { withTools: crypto.randomUUID(), withoutTools: crypto.randomUUID() }
		const referenceToken = crypto.randomUUID()
		const referenceTool = {
			name: "lookup_reference",
			inputSchema: {
				type: "object" as const,
				properties: { reference: { type: "string" } },
				required: ["reference"],
			},
			outputSchema: {
				type: "object" as const,
				properties: { found: { type: "boolean" } },
				required: ["found"],
			},
		}
		const invalidSchema = {
			type: "object" as const,
			properties: { reference: { $ref: "#/$defs/missing" } },
		}
		const invalidInput = {
			...referenceTool,
			name: "lookup_missing_input",
			inputSchema: invalidSchema,
		}
		const invalidOutput = {
			...referenceTool,
			name: "lookup_missing_output",
			outputSchema: invalidSchema,
		}
		const logs: Array<string> = []
		const phases: Array<{ readonly phase: string; readonly at: number }> = []
		const mark = (phase: string) => phases.push({ phase, at: Date.now() })
		Object.assign(task.meta, { workerLogs: logs, phases })
		const github = await startGitHubEmulator()
		const title = "Verify the release checklist"
		try {
			const issue = await github.openIssue(title)
			await withOAuthBrowser(
				async (fixture) => {
					const model = await startFakeOpenAIResponsesServer(({ toolOutputs }) =>
						toolOutputs.length === 0
							? {
									kind: "tool_call",
									name: "codemode",
									arguments: {
										code: `return await tools.mcp__github__get_issue({id: "${issue.number}"})`,
									},
								}
							: { kind: "reply", text: toolOutputs.at(-1) ?? "No tool result" },
					)
					const git = await startFakeGitHubServer([])
					let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
					try {
						mark("start Workers")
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
						mark("Workers ready")
						const api = piSessionHelpers({
							baseUrl: () => worker?.baseUrl ?? "",
							agentId: () => "",
							environmentId: () => "",
						})
						const createAccount = async (display_name: string, token: string) => {
							const vault = await api.createResource("/v1/vaults", { display_name })
							const account = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
								display_name,
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [fixture.provider.server] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token,
								},
							})
							return { vault: vault.id, credential: account.id }
						}
						const reader = await createAccount("Issue reader", staticAccounts.withTools)
						const empty = await createAccount("Empty account", staticAccounts.withoutTools)
						const reference = await createAccount("Reference reader", referenceToken)
						const environment = await api.createResource("/v1/environments", {
							name: "Preview workspace",
						})
						const agent = await api.createResource("/v1/agents", {
							name: "Issue helper",
							model: "gpt-4o-mini",
							mcp_servers: [{ type: "url", name: "github", url: fixture.provider.server }],
						})
						const previewInput = {
							vault_id: reader.vault,
							credential_id: reader.credential,
							server_url: fixture.provider.server,
						}
						const route = worker.baseUrl + "/connections/tools"
						const unauthed = await fetch(route, {
							method: "POST",
							body: new URLSearchParams(previewInput),
							redirect: "manual",
							headers: { "x-fixture-dashboard-origin": fixture.origin, origin: fixture.origin },
						})
						expect(unauthed.status).toBe(401)

						const ownerHeaders = {
							"x-fixture-dashboard-origin": fixture.origin,
							origin: fixture.origin,
						}
						const login = await fetch(worker.baseUrl + "/auth/sign-in", {
							method: "POST",
							headers: ownerHeaders,
							body: new URLSearchParams({ key: TEST_API_KEY }),
						})
						expect(login.status).toBe(204)
						const cookie = login.headers.get("set-cookie")?.split(";")[0]
						assert.ok(cookie, "Expected a signed fixture Dashboard session")
						const preview = (input: typeof previewInput & { readonly tool_name?: string }) =>
							fetch(route, {
								method: "POST",
								body: new URLSearchParams(input),
								headers: { ...ownerHeaders, cookie },
								signal: AbortSignal.timeout(20_000),
							})
						for (const [changes, status] of [
							[{ vault_id: empty.vault }, "unavailable"],
							[{ server_url: fixture.provider.server + "/other" }, "unavailable"],
							[{ server_url: "https://127.0.0.1/mcp" }, "invalid_server"],
						] as const) {
							const result = await preview({ ...previewInput, ...changes })
							expect(result.status).toBe(200)
							expect(await result.json()).toEqual({ status })
						}
						expect(fixture.mcp.tokens).toEqual([])
						expect(
							await (await preview({ ...previewInput, tool_name: "GET_ISSUE" })).json(),
						).toEqual({
							status: "schema_unavailable",
						})
						expect(
							await (
								await preview({
									...previewInput,
									vault_id: reference.vault,
									credential_id: reference.credential,
									tool_name: referenceTool.name,
								})
							).json(),
						).toEqual({
							status: "schema",
							name: referenceTool.name,
							input_schema: referenceTool.inputSchema,
							output_schema: referenceTool.outputSchema,
						})
						const referenceInput = {
							...previewInput,
							vault_id: reference.vault,
							credential_id: reference.credential,
						}
						expect(await (await preview(referenceInput)).json()).toMatchObject({
							status: "listed",
							tools: expect.arrayContaining([
								expect.objectContaining({ name: invalidInput.name }),
								expect.objectContaining({ name: invalidOutput.name }),
							]),
						})
						expect(
							await (await preview({ ...referenceInput, tool_name: invalidInput.name })).json(),
						).toEqual({ status: "schema_unavailable" })
						expect(
							await (await preview({ ...referenceInput, tool_name: invalidOutput.name })).json(),
						).toEqual({
							status: "schema",
							name: invalidOutput.name,
							input_schema: referenceTool.inputSchema,
						})
						mark("verify preview access")
						await withChrome(
							chrome,
							async (browser) => {
								const { send, evaluate } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
							if (button.disabled || button.getClientRects().length === 0 || (button.getAttribute('aria-label') ?? button.textContent.trim()) !== ${JSON.stringify(label)}) return false;
							button.click(); return true;
						})`),
										label,
									)
								const select = (suffix: string, value: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
							const field = document.querySelector(${JSON.stringify(`select[id^="agent-server-"][id$="-${suffix}"]`)});
							if (!field || field.disabled || ![...field.options].some(option => option.value === ${JSON.stringify(value)})) return false;
							field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event('change', { bubbles: true })); return true;
						})()`),
										suffix,
									)
								const contains = (text: string, within?: number) =>
									until(
										() =>
											evaluate<boolean>(
												`document.body.innerText.includes(${JSON.stringify(text)})`,
											),
										text,
										within,
									)
								await send("Page.navigate", { url: `${fixture.origin}/agents/${agent.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await contains("Issue helper")
								await send("Page.navigate", { url: `${fixture.origin}/vaults/${reference.vault}` })
								const vaultListsBefore = fixture.mcp.lists.length
								await click("Check connection for Reference reader")
								await click("List tools")
								await click("Inspect lookup_reference")
								await contains("Input schema")
								await contains('"reference"')
								await contains("Output schema")
								await contains('"found"')
								expect(fixture.mcp.lists.slice(vaultListsBefore)).toEqual([
									referenceToken,
									referenceToken,
								])
								mark("check the Vault account and both schemas")
								await send("Page.navigate", { url: `${fixture.origin}/agents/${agent.id}` })
								const agentListsBefore = fixture.mcp.lists.length
								await click("Edit")
								await select("access", "selected")
								await click("Preview connected tools")
								await select("preview-vault", reader.vault)
								await select("preview-credential", reader.credential)
								await click("List tools")
								await contains("get_issue")
								await click("Inspect get_issue")
								await contains("Input schema")
								await contains('"id"')
								await until(
									() =>
										evaluate<boolean>(`(() => {
							const search = document.querySelector('input[id$="-preview-search"]');
							if (!search) return false; search.focus(); return true;
						})()`),
									"the tool search field",
								)
								await send("Input.insertText", { text: "issue" })
								await contains("1 tool")
								await click("Add rule for get_issue")
								await contains("Included · Ask first")
								await select("tool-permission-0", "always_allow")
								await contains("Included · Always run")
								mark("add the discovered tool rule")

								await select("preview-vault", empty.vault)
								await select("preview-credential", empty.credential)
								await click("List tools")
								await contains("This account has no tools.")
								expect(
									await evaluate<boolean>(
										`!document.querySelector('input[id$="-preview-search"]')`,
									),
								).toBe(true)
								expect(fixture.mcp.lists.slice(agentListsBefore)).toEqual([
									staticAccounts.withTools,
									staticAccounts.withTools,
									staticAccounts.withoutTools,
								])

								fixture.mcp.accept([])
								await click("Refresh tools")
								await contains("Tools could not be listed.")
								fixture.mcp.accept(null)
								const publicListsBefore = fixture.mcp.lists.length
								const publicTokensBefore = fixture.mcp.tokens.length
								await select("preview-access-mode", "public")
								await click("List tools")
								await click("Inspect get_issue")
								await contains("Input schema")
								await contains('"id"')
								expect(fixture.mcp.lists.slice(publicListsBefore)).toEqual([undefined, undefined])
								expect(
									fixture.mcp.tokens
										.slice(publicTokensBefore)
										.every((token) => token === undefined),
								).toBe(true)
								expect(fixture.mcp.calls).toEqual([])
								mark("verify empty and unavailable previews")
								expect(
									await evaluate<string>(
										`document.querySelector('input[id^="agent-server-"][id$="-tool-0"]')?.value`,
									),
								).toBe("get_issue")
								fixture.mcp.accept([staticAccounts.withTools])
								await click("Save new version")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('nav[aria-label="Agent sections"]') !== null`,
										),
									"the saved Agent configuration",
									45_000,
								)
								await expect
									.poll(async () => (await api.apiJson(`/v1/agents/${agent.id}`)).body, {
										timeout: 45_000,
									})
									.toMatchObject({
										version: 2,
										tools: [
											{
												type: "mcp_toolset",
												mcp_server_name: "github",
												default_config: { enabled: false },
												configs: [
													{
														name: "get_issue",
														enabled: true,
														permission_policy: { type: "always_allow" },
													},
												],
											},
										],
									})
								const session = await api.createResource("/v1/sessions", {
									agent: { type: "agent", id: agent.id, version: 2 },
									environment_id: environment.id,
									mcp_server_credentials: [
										{ mcp_server_name: "github", credential_id: reader.credential },
									],
								} satisfies typeof CreateSessionBody.Encoded)
								mark("start a Session with revision 2")
								await send("Page.navigate", { url: `${fixture.origin}/sessions/${session.id}` })
								await until(
									() =>
										evaluate<boolean>(`(() => {
							const field = document.querySelector('textarea[aria-label="Message"]');
							if (!field || field.disabled) return false; field.focus(); return true;
						})()`),
									"the Session composer",
								)
								await send("Input.insertText", { text: "Read the issue." })
								await click("Send")
								await contains(title, 45_000)
								await api.waitForSession(
									session.id,
									(state) => state.status === "idle" && state.turn === 1,
									45_000,
									signal,
								)
								expect((await api.apiJson(`/v1/sessions/${session.id}`)).body).toMatchObject({
									agent: { id: agent.id, version: 2 },
									mcp_server_credentials: [
										{ mcp_server_name: "github", credential_id: reader.credential },
									],
								})
								expect(
									(await api.listAllEvents(session.id)).filter(
										({ type }) => type === "agent.tool_result",
									),
								).toMatchObject([{ is_error: false }])
								expect(fixture.mcp.calls).toMatchObject([
									{
										tool: "get_issue",
										token: staticAccounts.withTools,
										arguments: { id: String(issue.number) },
									},
								])
								Object.assign(task.meta, {
									verification: {
										agentVersion: 2,
										publicLists: 2,
										previewToolCalls: 0,
										sessionToolCalls: 1,
										issueNumber: issue.number,
									},
								})
								mark("verify the committed Session result")
							},
							{ arguments: fixture.browserArguments },
						)
					} finally {
						try {
							await worker?.stop()
						} finally {
							await Promise.all([model.close(), git.close()])
						}
					}
				},
				{
					staticAccounts,
					allowPublicMcp: true,
					alternateCatalog: {
						token: referenceToken,
						tools: [referenceTool, invalidInput, invalidOutput],
					},
					readIssue: async (id) =>
						Number(id) === issue.number ? (await github.readIssue(issue.number)).title : undefined,
				},
			)
		} finally {
			await github.close()
		}
	},
)
