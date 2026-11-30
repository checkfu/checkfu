import assert from "node:assert/strict"
import { it } from "vitest"
import { startPiSessionStack } from "../../api/test/workerd/PiSessionStack.ts"
import { withStaticMcpConnection } from "../../api/test/workerd/StaticMcpRevocationJourney.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"archives a vault in Chrome and refuses the next tool call in the same Session",
	{ timeout: 240_000, tags: ["acceptance", "static-mcp-revocation-ui"] },
	async ({ task, signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the native browser credential journey")
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		const stack = await startPiSessionStack({ signal, logs })
		try {
			await withStaticMcpConnection(stack, async ({ agent, vault, credential }, api, verify) => {
				const session = await api.createResource("/v1/sessions", {
					agent,
					environment_id: stack.environmentId,
					mcp_server_credentials: [{ mcp_server_name: "reading", credential_id: credential }],
				})
				const forward: typeof fetch = (input, init) => {
					const request = new Request(input, init)
					const url = new URL(request.url)
					return fetch(new Request(stack.worker.baseUrl + url.pathname + url.search, request))
				}
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser) => {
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
							const visible = (text: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.querySelector("main")?.innerText.includes(${JSON.stringify(text)})`,
										),
									text,
								)
							const sessionUrl = origin + "/sessions/" + session.id
							await send("Page.navigate", { url: sessionUrl })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await verify({
								session: session.id,
								target: "vault",
								visibleReply: async (text: string) => {
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session transcript"] > li')].some(row =>
												row.firstElementChild?.firstElementChild?.textContent === "Agent" && row.innerText.includes(${JSON.stringify(text)}))`),
										text,
									)
								},
								send: async (prompt) => {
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
								archive: async () => {
									await send("Page.navigate", { url: origin + "/vaults/" + vault })
									await visible("Reading list access")
									await click("Archive")
									await visible("Archived")
									await send("Page.navigate", { url: sessionUrl })
								},
							})
						}),
					TEST_API_KEY,
				)
			})
		} finally {
			try {
				await stack.worker.stop()
			} finally {
				await Promise.all([stack.fakeOpenAI.close(), stack.fakeGitHub.close()])
			}
		}
	},
)
