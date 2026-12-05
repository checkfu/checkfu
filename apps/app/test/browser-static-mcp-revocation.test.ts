import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { startFakeMcpServer } from "../../api/test/workerd/FakeMcpServer.ts"
import { mcpToolDiscoveryJourney } from "../../api/test/workerd/McpToolDiscoveryJourney.ts"
import {
	piSessionHelpers,
	PI_WORKER_STARTUP_TIMEOUT_MS,
	startPiSessionStack,
} from "../../api/test/workerd/PiSessionStack.ts"
import type { StaticMcpConnection } from "../../api/test/workerd/StaticMcpRevocationJourney.ts"
import { withStaticMcpConnection } from "../../api/test/workerd/StaticMcpRevocationJourney.ts"
import { withStaticMcpServer } from "../../api/test/workerd/StaticMcpFixture.ts"
import { TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import type { openDevtools } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
type Stack = Awaited<ReturnType<typeof startPiSessionStack>>

const sessionPath = (id: string) => "/sessions/" + id

const dashboardSession = (browser: Awaited<ReturnType<typeof openDevtools>>, origin: string) => {
	const { send, evaluate } = browser
	const click = (text: string, selector = "main button, form button") =>
		until(
			() =>
				evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(button => {
					if (button.disabled || button.getClientRects().length === 0 || button.textContent.trim() !== ${JSON.stringify(text)}) return false;
					button.click();
					return true;
				})`),
			text,
		)
	const open = async (path: string) => {
		await send("Page.navigate", { url: origin + path })
	}
	return {
		click,
		open,
		openToolResult: async (name: string) => {
			await until(
				() =>
					evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session transcript"] details > summary')]
					.some(summary => {
						if (summary.firstElementChild?.textContent !== ${JSON.stringify(name)}) return false;
						if (!summary.parentElement.open) summary.click();
						return summary.parentElement.open;
					})`),
				`open the result of ${name}`,
			)
		},
		shows: (selector: string, text: string) =>
			until(
				() =>
					evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})]
					.some(element => element.getClientRects().length > 0 && element.innerText.includes(${JSON.stringify(text)}))`),
				text,
			),
		signIn: async (path: string) => {
			await open(path)
			await enterDashboardKey(browser, TEST_API_KEY)
			await click("Sign in")
		},
		select: (selector: string, value: string) =>
			until(
				() =>
					evaluate<boolean>(`(() => {
						const field = document.querySelector(${JSON.stringify(selector)});
						if (!(field instanceof HTMLSelectElement) || field.disabled) return false;
						field.value = ${JSON.stringify(value)};
						field.dispatchEvent(new Event('change', { bubbles: true }));
						return true;
					})()`),
				selector,
			),
		fill: async (selector: string, value: string) => {
			await until(
				() =>
					evaluate<boolean>(`(() => {
					const field = document.querySelector(${JSON.stringify(selector)});
					if (!(field instanceof HTMLInputElement) || field.disabled) return false;
					field.focus();
					return document.activeElement === field;
				})()`),
				selector,
			)
			await send("Input.insertText", { text: value })
		},
		vaultStatus: async (status: "Active" | "Archived") => {
			await until(
				() =>
					evaluate<boolean>(`[...document.querySelectorAll("main header h1")].some(
						heading => heading.textContent.trim() === "Reading list access" &&
							heading.nextElementSibling?.textContent.trim() === ${JSON.stringify(status)}
					)`),
				`the Vault header to show ${status}`,
			)
		},
		visibleReply: async (text: string) => {
			await until(
				() =>
					evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session transcript"] > li')].some(row =>
					row.firstElementChild?.firstElementChild?.textContent === "Agent" && row.innerText.includes(${JSON.stringify(text)}))`),
				text,
			)
		},
		sendPrompt: async (prompt: string) => {
			await until(
				() =>
					evaluate<boolean>(`(() => {
					const field = document.querySelector('textarea[aria-label="Message"]');
					if (!field || field.disabled) return false;
					field.focus();
					return document.activeElement === field;
				})()`),
				"the Session composer",
			)
			await send("Input.insertText", { text: prompt })
			await click("Send")
		},
	}
}

const withNativeDashboard = async (
	executable: string,
	signal: AbortSignal,
	logs: Array<string>,
	run: (
		stack: Stack,
		page: ReturnType<typeof dashboardSession>,
		archiveStatus: () => number | undefined,
	) => Promise<void>,
	responseFor?: (request: Request, url: URL) => Response | undefined,
) => {
	const stack = await startPiSessionStack({ signal, logs })
	try {
		let archiveStatus: number | undefined
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			const override = responseFor?.(request, url)
			if (override !== undefined) {
				return override
			}
			const response = await fetch(
				new Request(stack.worker.baseUrl + url.pathname + url.search, request),
			)
			if (request.method === "POST" && /^\/v1\/vaults\/[^/]+\/archive$/u.test(url.pathname)) {
				archiveStatus = response.status
			}
			return response
		}
		await withDashboard(
			forward,
			(origin) =>
				withChrome(executable, (browser) =>
					run(stack, dashboardSession(browser, origin), () => archiveStatus),
				),
			TEST_API_KEY,
		)
	} finally {
		try {
			await stack.worker.stop()
		} finally {
			await Promise.all([stack.fakeOpenAI.close(), stack.fakeGitHub.close()])
		}
	}
}

const createSession = (
	api: ReturnType<typeof piSessionHelpers>,
	environmentId: string,
	{ agent, credential }: Pick<StaticMcpConnection, "agent" | "credential">,
) =>
	api.createResource("/v1/sessions", {
		agent,
		environment_id: environmentId,
		mcp_server_credentials: [{ mcp_server_name: "reading", credential_id: credential }],
	})

it.skipIf(!required && !chrome)(
	"archives a vault in Chrome and refuses the next tool call in the same Session",
	{ timeout: 240_000, tags: ["acceptance", "static-mcp-revocation-ui"] },
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the native browser credential journey")
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		await withNativeDashboard(chrome, signal, logs, async (stack, page, archiveStatus) => {
			await withStaticMcpConnection(stack, async (connection, api, verify) => {
				const session = await createSession(api, stack.environmentId, connection)
				await page.signIn(sessionPath(session.id))
				await verify({
					session: session.id,
					target: "vault",
					visibleReply: page.visibleReply,
					send: page.sendPrompt,
					archive: async () => {
						await page.open("/vaults/" + connection.vault)
						await page.vaultStatus("Active")
						await page.click("Archive")
						const status = await until(archiveStatus, "the Vault Archive HTTP response")
						assert.ok(status === 200 || status === 202, `Vault Archive returned HTTP ${status}.`)
						await page.vaultStatus("Archived")
						await page.open(sessionPath(session.id))
					},
				})
			})
		})
	},
)

it.skipIf(!required && !chrome)(
	"discovers and calls an external MCP tool without exposing its credential in Chrome",
	{ timeout: 240_000, tags: ["acceptance", "agent-mcp-tools-ui"] },
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the native browser MCP journey")
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		await withNativeDashboard(chrome, signal, logs, async (stack, page) => {
			await mcpToolDiscoveryJourney(stack, ({ api, agent, credential }) =>
				Promise.resolve({
					create: async () => {
						const session = await createSession(api, stack.environmentId, { agent, credential })
						await page.signIn(sessionPath(session.id))
						return session
					},
					send: (_id, prompt) => page.sendPrompt(prompt),
					visibleReply: page.visibleReply,
				}),
			)
		})
	},
)

it.skipIf(!required && !chrome)(
	"uses only the MCP tools selected in the Agent editor",
	{ timeout: 240_000, tags: ["acceptance", "agent-mcp-tool-selection-ui"] },
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the browser tool selection journey")
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		await withNativeDashboard(chrome, signal, logs, (stack, page) =>
			withStaticMcpServer(stack, async ({ agent, api, credential, token, upstream }) => {
				const model = stack.fakeOpenAI
				model.setHandler(({ toolOutputs }) => {
					if (toolOutputs.length === 0) {
						return {
							kind: "tool_call",
							name: "codemode",
							arguments: { code: 'return await tools.mcp__reading__echo({text:"Selected tool"})' },
						}
					}
					if (toolOutputs.length === 1) {
						return {
							kind: "tool_call",
							name: "codemode",
							arguments: { code: "return await tools.mcp__reading__leak({})" },
						}
					}
					return { kind: "reply", text: toolOutputs[0] ?? "" }
				})
				await page.signIn(`/agents/${agent}`)
				await page.click("Edit")
				await page.select('select[id^="agent-server-"][id$="-access"]', "selected")
				await page.click("Rule for one tool")
				await page.fill('input[id^="agent-server-"][id$="-tool-0"]', "echo")
				await page.select('select[id^="agent-server-"][id$="-tool-permission-0"]', "always_allow")
				await page.click("Save new version")

				await expect
					.poll(async () => (await api.apiJson(`/v1/agents/${agent}`)).body)
					.toMatchObject({
						version: 2,
						tools: [
							{
								type: "mcp_toolset",
								mcp_server_name: "reading",
								default_config: { enabled: false },
								configs: [{ name: "echo", enabled: true }],
							},
						],
					})
				const session = await createSession(api, stack.environmentId, { agent, credential })
				await page.open(sessionPath(session.id))
				await page.sendPrompt("Check tool access.")
				await page.visibleReply("echo:Selected tool")
				const settled = await api.waitForSession(
					session.id,
					(state) => state.status === "idle" && state.turn === 1,
					60_000,
					signal,
				)
				expect(settled).toMatchObject({
					agent: { id: agent, version: 2 },
				})
				const events = await until(async () => {
					const history = await api.listAllEvents(session.id)
					return history.some(
						(event) =>
							event.type === "session.status_idle" &&
							event.turn === 1 &&
							event.stop_reason?.type === "end_turn",
					)
						? history
						: undefined
				}, "the first turn's committed history")
				const calls = events.filter(({ type }) => type === "agent.tool_use")
				expect(calls.map(({ name }) => name)).toEqual(["codemode", "codemode"])
				const [allowed, refused] = calls
				assert.ok(allowed?.tool_use_id && refused?.tool_use_id)
				expect(refused.tool_use_id).not.toBe(allowed.tool_use_id)
				expect(events.filter(({ type }) => type === "agent.tool_result")).toMatchObject([
					{ tool_use_id: allowed.tool_use_id, is_error: false },
					{ tool_use_id: refused.tool_use_id, is_error: true },
				])
				const reply = events.findLast(({ type }) => type === "agent.message")
				expect(reply?.content?.[0]?.text).toContain("echo:Selected tool")
				expect(upstream.calls).toMatchObject([
					{ tool: "echo", token, arguments: { text: "Selected tool" } },
				])
			}),
		)
	},
)

it.skipIf(!required && !chrome)(
	"shows an unconfirmed tool write in the Automation run and Session transcript",
	{
		timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 240_000,
		tags: ["acceptance", "unconfirmed-mcp-outcomes-ui"],
	},
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the native browser tool outcome journey")
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		const token = "fixture-delivery-account"
		const issue = "Check the delivery address"
		const issues: Array<string> = []
		const releaseReply = Promise.withResolvers<void>()
		const releaseFollowUp = Promise.withResolvers<string>()
		const followUp = "Read the delivery notes without making changes."
		const followUpReply = "The delivery notes are available."
		let outcomeSession: string | undefined
		const outcomeChecks: Array<string | null> = []
		const outcomeRead = (request: Request, url: URL) => {
			if (
				outcomeSession === undefined ||
				url.pathname !== `/v1/sessions/${outcomeSession}/events` ||
				request.method !== "GET" ||
				!url.searchParams.getAll("types").includes("agent.mcp_tool_result")
			) {
				return undefined
			}
			outcomeChecks.push(url.searchParams.get("page"))
			return outcomeChecks.length === 1
				? Response.json(
						{
							error: { type: "upstream_error", message: "The event journal read was interrupted." },
						},
						{ status: 503 },
					)
				: undefined
		}
		const upstream = await startFakeMcpServer([token], {
			modern: true,
			createIssue: async (title) => {
				const number = issues.push(title)
				await releaseReply.promise
				return number
			},
			failToolReply: { name: "create_issue", kind: "internal" },
		})
		try {
			const runJourney = async (stack: Stack, page: ReturnType<typeof dashboardSession>) => {
				stack.fakeOpenAI.setHandler(({ toolOutputs, lastUserText }) => {
					if (lastUserText === followUp) {
						return { kind: "hold", release: releaseFollowUp.promise }
					}
					if (toolOutputs.length >= 2) {
						return { kind: "reply", text: "The delivery issue needs verification." }
					}
					if (toolOutputs.length === 1) {
						return {
							kind: "tool_call",
							name: "mcp__delivery__create_issue",
							arguments: { title: issue },
						}
					}
					return { kind: "tool_call", name: "tool_search", arguments: { query: "create_issue" } }
				})
				const api = piSessionHelpers({
					baseUrl: () => stack.worker.baseUrl,
					agentId: () => stack.agentId,
					environmentId: () => stack.environmentId,
				})
				const agent = await api.createResource("/v1/agents", {
					name: "Delivery Agent",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "delivery", url: upstream.url }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "delivery",
							default_config: { permission_policy: { type: "always_allow" } },
						},
					],
				})
				const vault = await api.createResource("/v1/vaults", { display_name: "Delivery account" })
				const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [upstream.url] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token,
					},
				})
				const created = await api.apiJson<{ readonly id: string }>("/v1/automations", {
					method: "POST",
					headers: { "idempotency-key": "delivery-run" },
					body: {
						name: "Create delivery issue",
						agent: agent.id,
						environment_id: stack.environmentId,
						vault_ids: [vault.id],
						mcp_server_credentials: [{ mcp_server_name: "delivery", credential_id: credential.id }],
						initial_events: [userMessage("Create a delivery issue.")],
					},
				})
				expect([201, 202]).toContain(created.status)
				const automation = await api.pollResourceReady<{ readonly id: string }>(
					`/v1/automations/${created.body.id}`,
				)
				await page.signIn(`/automations/${automation.id}`)
				await page.click("Run now")
				const runPath = `/v1/automations/${automation.id}/runs/1`
				const run = await api.pollResourceReady<{ readonly session_id: string }>(
					runPath,
					(row) => typeof row.session_id === "string",
					45_000,
					signal,
				)
				outcomeSession = run.session_id
				await page.open(`/automations/${automation.id}/runs/1`)
				await page.shows('[aria-label="Session status"]', "Running")
				releaseReply.resolve()
				const events = await until(
					async () => {
						const history = await api.listAllEvents(run.session_id)
						return history.some(
							(event) =>
								event.type === "session.status_idle" &&
								event.turn === 1 &&
								event.stop_reason?.type === "end_turn",
						)
							? history
							: undefined
					},
					"the first Run turn to commit",
					60_000,
				)
				const call = events.find(({ type }) => type === "agent.mcp_tool_use")
				assert.ok(call?.tool_use_id)
				expect(issues).toEqual([issue])
				expect(upstream.calls).toMatchObject([
					{ tool: "create_issue", arguments: { title: issue }, token },
				])
				expect(events.filter(({ type }) => type === "agent.mcp_tool_result")).toMatchObject([
					{
						tool_use_id: call.tool_use_id,
						is_error: true,
						unconfirmed: true,
					},
				])

				await page.shows('[aria-label="Automation result"]', "Completed")
				const firstCompletion = events.find(
					(event) =>
						event.type === "session.status_idle" &&
						event.turn === 1 &&
						event.stop_reason?.type === "end_turn",
				)
				assert.ok(firstCompletion)
				const { first_turn: firstTask } = await api.pollResourceReady<{
					readonly first_turn?: { readonly status: string; readonly event_seq: number }
				}>(runPath, (row) => row.first_turn?.status === "completed", 20_000, signal)
				expect(firstTask).toMatchObject({ status: "completed", event_seq: firstCompletion.seq })
				const terminalCursor = String(firstCompletion.seq)
				await page.shows('[aria-label="Run details"]', "Could not verify tool outcomes.")
				expect(outcomeChecks).toEqual([terminalCursor])
				await page.click("Retry tool check")
				await page.shows('[aria-label="Run details"]', "A tool outcome is unconfirmed.")
				expect(outcomeChecks).toEqual([terminalCursor, terminalCursor])
				expect(issues).toEqual([issue])
				const [reply] = await Promise.all([
					api.replyAfterTurn(run.session_id, followUp, 2),
					page.shows('[aria-label="Session status"]', "Running").finally(() => {
						releaseFollowUp.resolve(followUpReply)
					}),
				])
				expect(reply).toBe(followUpReply)
				await page.shows('[aria-label="Session status"]', "Idle")
				expect((await api.apiJson(runPath)).body).toMatchObject({ first_turn: firstTask })
				expect(issues).toEqual([issue])
				await page.shows('[aria-label="Automation result"]', "Completed")
				await page.shows('[aria-label="Run details"]', "A tool outcome is unconfirmed.")
				await page.open(`/automations/${automation.id}/runs/1`)
				await page.shows('[aria-label="Run details"]', "A tool outcome is unconfirmed.")
				await page.click("Open session", "main a")
				const transcript = '[aria-label="Session transcript"]'
				await page.shows(`${transcript} summary`, "Outcome unconfirmed")
				await page.openToolResult("create_issue")
				await page.shows(`${transcript} details[open] pre`, "Check the provider before retrying.")
			}
			await withNativeDashboard(chrome, signal, logs, runJourney, outcomeRead)
		} finally {
			releaseReply.resolve()
			releaseFollowUp.resolve(followUpReply)
			await upstream.close()
		}
	},
)
