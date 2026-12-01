import assert from "node:assert/strict"
import { it } from "vitest"
import { mcpToolDiscoveryJourney } from "../../api/test/workerd/McpToolDiscoveryJourney.ts"
import { startPiSessionStack } from "../../api/test/workerd/PiSessionStack.ts"
import type { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import type { StaticMcpConnection } from "../../api/test/workerd/StaticMcpRevocationJourney.ts"
import { withStaticMcpConnection } from "../../api/test/workerd/StaticMcpRevocationJourney.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import type { openDevtools } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
type Stack = Awaited<ReturnType<typeof startPiSessionStack>>

const sessionPath = (id: string) => "/sessions/" + id

const dashboardSession = (browser: Awaited<ReturnType<typeof openDevtools>>, origin: string) => {
	const { send, evaluate } = browser
	const click = (text: string) =>
		until(
			() =>
				evaluate<boolean>(`[...document.querySelectorAll("main button, form button")].some(button => {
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
		signIn: async (id: string) => {
			await open(sessionPath(id))
			await enterDashboardKey(browser, TEST_API_KEY)
			await click("Sign in")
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
) => {
	const stack = await startPiSessionStack({ signal, logs })
	try {
		let archiveStatus: number | undefined
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const url = new URL(request.url)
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
				await page.signIn(session.id)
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
						await page.signIn(session.id)
						return session
					},
					send: (_id, prompt) => page.sendPrompt(prompt),
					visibleReply: page.visibleReply,
				}),
			)
		})
	},
)
