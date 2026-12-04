import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "../../api/test/workerd/FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { startGitHubEmulator } from "../../api/test/workerd/GitHubEmulator.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import type { openDevtools } from "./helpers/Chrome.ts"
import { withOAuthBrowser } from "./helpers/OAuthBrowser.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
type Tab = Awaited<ReturnType<typeof openDevtools>>

const controls = ({ send, evaluate }: Tab) => {
	const click = (name: string, tag = "button") =>
		until(
			() =>
				evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(tag)})].some(node => {
			if (node.disabled || !node.getClientRects().length || (node.getAttribute('aria-label') ?? node.textContent.trim()) !== ${JSON.stringify(name)}) return false;
			node.click(); return true;
		})`),
			name,
		)
	const fill = async (selector: string, value: string) => {
		await until(
			() =>
				evaluate<boolean>(`(() => {
			const field = document.querySelector(${JSON.stringify(selector)});
			if (!field || field.disabled) return false;
			field.focus(); field.select(); return true;
		})()`),
			selector,
		)
		await send("Input.insertText", { text: value })
	}
	const choose = (suffix: string, value: string) =>
		until(
			() =>
				evaluate<boolean>(`(() => {
		const select = document.querySelector(${JSON.stringify(`select[id$="${suffix}"]`)});
		const value = ${JSON.stringify(value)};
		if (!select || select.disabled || ![...select.options].some(option => option.value === value && !option.disabled)) return false;
		select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); return true;
	})()`),
			"choose " + suffix,
		)
	const text = (value: string) =>
		until(
			() =>
				evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(value)}) === true`),
			value,
			35_000,
		)
	const link = (name: string) =>
		until(
			() =>
				evaluate<string | undefined>(`[...document.querySelectorAll('a')].find(a =>
				a.textContent.trim() === ${JSON.stringify(name)})?.href`),
			name,
		)
	return { click, fill, choose, text, link }
}

it.skipIf(!required && !chrome)(
	"connects from an Agent draft, reviews a bound Session and preserves the account in an Automation",
	{ timeout: 420_000, tags: ["acceptance", "agent-connection-handoff-ui"] },
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the Agent connection handoff journey")
		const logs: Array<string> = []
		const phases: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs, phases })
		const github = await startGitHubEmulator()
		const title = "Verify the handoff issue"
		const approvedTitle = "Issue approved in the test session"
		const deniedTitle = "Issue denied in the test session"
		const unattendedTitle = "Issue refused by the automation"
		const readPrompt = "Read the handoff issue"
		const approvePrompt = "Create the approved issue"
		const denyPrompt = "Create the denied issue"
		const unattendedPrompt = "Read the handoff issue, then create the unattended issue"
		const staticAccounts = {
			withTools: "fixture-handoff-existing-account",
			withoutTools: "fixture-handoff-empty-account",
		}
		try {
			const seeded = await github.openIssue(title)
			await withOAuthBrowser(
				async (fixture) => {
					const baselines = new Map<string, number>()
					const model = await startFakeOpenAIResponsesServer(({ lastUserText, toolOutputs }) => {
						const first = baselines.get(lastUserText) ?? toolOutputs.length
						baselines.set(lastUserText, first)
						const step = toolOutputs.length - first
						const readFirst = lastUserText === readPrompt || lastUserText === unattendedPrompt
						if (readFirst && step === 0) {
							return {
								kind: "tool_call",
								name: "codemode",
								arguments: {
									code: `return await tools.mcp__issues__get_issue({id:${JSON.stringify(String(seeded.number))}})`,
								},
							}
						}
						const writeStep = step - Number(readFirst)
						if (lastUserText !== readPrompt && writeStep === 0) {
							return {
								kind: "tool_call",
								name: "tool_search",
								arguments: { query: "create_issue" },
							}
						}
						if (lastUserText !== readPrompt && writeStep === 1) {
							const issue =
								lastUserText === approvePrompt
									? approvedTitle
									: lastUserText === denyPrompt
										? deniedTitle
										: unattendedTitle
							return {
								kind: "tool_call",
								name: "mcp__issues__create_issue",
								arguments: { title: issue },
							}
						}
						return { kind: "reply", text: toolOutputs.at(-1) ?? "No tool result" }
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
						const api = piSessionHelpers({
							baseUrl: () => worker?.baseUrl ?? "",
							agentId: () => "",
							environmentId: () => "",
						})
						const finishedTurn = (session: string, turn: number) =>
							until(
								async () => {
									signal.throwIfAborted()
									const events = await api.listAllEvents(session)
									const tail = events.at(-1)
									return tail?.turn === turn && tail.stop_reason?.type === "end_turn"
										? events
										: undefined
								},
								`committed turn ${turn}`,
								45_000,
							)
						const existingVault = await api.createResource("/v1/vaults", {
							display_name: "Existing Vault",
						})
						const existing = await api.createResource(
							`/v1/vaults/${existingVault.id}/credentials`,
							{
								display_name: "Existing issue account",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [fixture.provider.server] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: staticAccounts.withTools,
								},
							},
						)
						const environment = await api.createResource("/v1/environments", {
							name: "Issue workspace",
						})
						phases.push("Workers and resources ready")
						await withChrome(
							chrome,
							async (browser) => {
								const page = controls(browser)
								await browser.send("Page.navigate", { url: fixture.origin + "/agents/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await page.click("Sign in")
								await page.fill("#agent-name", "Handoff Agent")
								await page.fill("#agent-model", "gpt-4o-mini")
								await page.fill("#agent-description", "Keep this Agent draft through consent")
								await page.click("Add server")
								await page.fill('input[id^="agent-server-"][id$="-name"]', "issues")
								await page.fill('input[id^="agent-server-"][id$="-url"]', fixture.provider.server)
								await page.click("Preview connected tools")
								await page.choose("-preview-vault", existingVault.id)
								await page.choose("-preview-credential", existing.id)
								await page.click("Use for test session")
								await page.text("Test account · Existing issue account")
								const linked = await page.link("Connect an account (new tab)")
								expect(new URL(linked).pathname).toBe("/vaults/" + existingVault.id)
								expect(new URL(linked).searchParams.get("server")).toBe(fixture.provider.server)
								await page.choose("-preview-vault", "")
								const newVaultLink = await page.link("Create a Vault (new tab)")
								expect(new URL(newVaultLink).pathname).toBe("/vaults/new")
								await page.click("Create a Vault (new tab)", "a")
								const consentTab = await browser.waitForTab(newVaultLink)
								const consent = controls(consentTab)
								await consent.fill("#resource-name", "Issue tools")
								await consent.click("Create vault")
								const vaultId = await until(
									() =>
										consentTab.evaluate<string | undefined>(
											String.raw`location.pathname.match(/^\/vaults\/(vlt_[^/]+)$/u)?.[1]`,
										),
									"the new Vault",
								)
								expect(
									await consentTab.evaluate<string | null>(
										'new URL(location.href).searchParams.get("server")',
									),
								).toBe(fixture.provider.server)
								await consent.fill('input[id^="oauth-"][id$="-name"]', "Issue reader")
								await consent.click("Continue to sign in")
								await consent.text("Allow access to tools")
								await consent.click("Allow access")
								await consent.text("Issue reader")
								expect(fixture.provider.counts().exchanges).toBe(1)
								const account = await until(async () => {
									const result = await api.apiJson<{
										readonly data: ReadonlyArray<{
											readonly id: string
											readonly display_name: string
											readonly custody: string
										}>
									}>("/v1/vaults/" + vaultId + "/credentials")
									return result.body.data.find(
										({ display_name, custody }) =>
											display_name === "Issue reader" && custody === "held",
									)
								}, "the connected Vault account")
								await browser.send("Page.bringToFront")
								expect(
									await browser.evaluate<string>(
										'document.querySelector("#agent-description")?.value',
									),
								).toBe("Keep this Agent draft through consent")
								await page.click("Refresh Vaults")
								await page.choose("-preview-vault", vaultId)
								await page.choose("-preview-credential", account.id)
								await page.choose("-access", "selected")
								await page.click("List tools")
								await page.click("Add rule for get_issue")
								await page.choose("-tool-permission-0", "always_allow")
								await page.click("Add rule for create_issue")
								await page.click("Use for test session")
								await page.text("Test account · Issue reader")
								await page.click("Create and test")
								phases.push("OAuth account connected and Agent draft saved")
								await page.text("New session")
								const url = await browser.evaluate<string>("location.href")
								const agent = new URL(url).searchParams.get("agent")
								assert.ok(agent, "Expected a pinned Agent for the test Session")
								expect(new URL(url).searchParams.get("agent_version")).toBe("1")
								await until(
									() =>
										browser.evaluate<boolean>(`[...document.querySelectorAll('select')].some(select =>
							select.value === ${JSON.stringify(account.id)} && [...select.options].some(option =>
								option.value === select.value && option.textContent.includes("Issue reader")))`),
									"the prefilled named account",
								)
								await page.fill(
									'textarea[placeholder="Describe what you want the agent to do"]',
									readPrompt,
								)
								await page.click("Start session")
								const session = await until(
									async () => {
										const pathname = await browser.evaluate<string>("location.pathname")
										return /^\/sessions\/sess_/.test(pathname)
											? pathname.split("/").at(-1)
											: undefined
									},
									"the test Session",
									35_000,
								)
								const binding = { mcp_server_name: "issues", credential_id: account.id }
								await page.text(title)
								await finishedTurn(session, 1)
								expect((await api.apiJson("/v1/sessions/" + session)).body).toMatchObject({
									agent: { id: agent, version: 1 },
									environment_id: environment.id,
									mcp_server_credentials: [binding],
								})
								phases.push("Session read the emulator issue through the pinned account")
								const ask = async (prompt: string) => {
									await page.fill('textarea[aria-label="Message"]', prompt)
									await page.click("Send")
								}
								await ask(approvePrompt)
								await page.click("Allow")
								const approved = await finishedTurn(session, 2)
								expect(approved).toContainEqual(
									expect.objectContaining({ type: "user.tool_confirmation", result: "allow" }),
								)
								expect((await github.issues()).map(({ title }) => title)).toEqual(
									expect.arrayContaining([title, approvedTitle]),
								)
								await ask(denyPrompt)
								await page.click("Deny")
								const denied = await finishedTurn(session, 3)
								expect(denied).toContainEqual(
									expect.objectContaining({ type: "user.tool_confirmation", result: "deny" }),
								)
								phases.push("approved and denied the write in a Session")
								await page.click("Schedule this session", "a")
								await page.fill("#automation-message", unattendedPrompt)
								await page.click("On demand")
								await page.click("Create automation")
								const automation = await until(async () => {
									const pathname = await browser.evaluate<string>("location.pathname")
									return /^\/automations\/auto_/.test(pathname)
										? pathname.split("/").at(-1)
										: undefined
								}, "the saved Automation")
								expect((await api.apiJson("/v1/automations/" + automation)).body).toMatchObject({
									agent: { id: agent, version: 1 },
									environment_id: environment.id,
									mcp_server_credentials: [binding],
									schedule: null,
								})
								await page.click("Run now")
								const runSession = await until(
									async () => {
										const result = await api.apiJson<{
											readonly data: ReadonlyArray<{
												readonly session_id: string | null
												readonly trigger: { readonly type: string }
											}>
										}>("/v1/automations/" + automation + "/runs")
										return result.body.data.find(({ trigger }) => trigger.type === "manual")
											?.session_id
									},
									"the unattended run Session",
									45_000,
								)
								const automatedEvents = await finishedTurn(runSession, 1)
								expect((await api.apiJson("/v1/sessions/" + runSession)).body).toMatchObject({
									agent: { id: agent, version: 1 },
									environment_id: environment.id,
									mcp_server_credentials: [binding],
								})
								const writes = fixture.mcp.calls.filter(({ tool }) => tool === "create_issue")
								expect(writes.map(({ arguments: args }) => args)).toEqual([
									{ title: approvedTitle },
								])
								expect((await github.issues()).map(({ title }) => title).sort()).toEqual(
									[title, approvedTitle].sort(),
								)
								expect(fixture.mcp.calls.map(({ tool }) => tool)).toEqual([
									"get_issue",
									"create_issue",
									"get_issue",
								])
								expect(
									fixture.mcp.calls.every(
										({ token }) => token !== undefined && token !== staticAccounts.withTools,
									),
								).toBe(true)
								const attempt = automatedEvents.find(
									({ type, name, mcp_server_name }) =>
										type === "agent.mcp_tool_use" &&
										name === "create_issue" &&
										mcp_server_name === "issues",
								)
								expect(attempt?.tool_use_id).toEqual(expect.any(String))
								expect(automatedEvents).toContainEqual(
									expect.objectContaining({
										type: "agent.mcp_tool_result",
										tool_use_id: attempt?.tool_use_id,
										is_error: true,
										content: expect.arrayContaining([
											expect.objectContaining({
												text: expect.stringContaining(
													"create_issue needs a person's approval. This session was started by an automation.",
												),
											}),
										]),
									}),
								)
								Object.assign(task.meta, {
									verification: {
										agentVersion: 1,
										sessionTools: fixture.mcp.calls.length,
										approvedWrites: writes.length,
										unattendedWrites: 0,
									},
								})
								phases.push("Automation preserved the exact binding and refused the write")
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
					readIssue: async (id) =>
						Number(id) === seeded.number
							? (await github.readIssue(seeded.number)).title
							: undefined,
					createIssue: async (title) => (await github.openIssue(title)).number,
				},
			)
		} finally {
			await github.close()
		}
	},
)
