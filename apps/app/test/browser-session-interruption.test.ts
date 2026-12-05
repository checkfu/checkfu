import assert from "node:assert/strict"
import { it } from "vitest"
import { piSessionHelpers, startPiSessionStack } from "../../api/test/workerd/PiSessionStack.ts"
import {
	completedReply,
	interruptedPreview,
	sessionInterruptionJourney,
} from "../../api/test/workerd/SessionInterruptionJourney.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"clears an interrupted live reply and sends a new message from the same session in Chrome",
	{ tags: ["acceptance", "session-interruption-ui"], timeout: 240_000 },
	async ({ signal, task }) => {
		assert.ok(chrome, "Set CHROME_PATH for the interruption journey")
		const { worker, fakeOpenAI, fakeGitHub, agentId, environmentId } = await startPiSessionStack({
			signal,
		})
		try {
			const { createSession } = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => agentId,
				environmentId: () => environmentId,
			})
			const { id } = await createSession()
			await withDashboard(
				(input, init) => {
					const request = new Request(input, init)
					const url = new URL(request.url)
					return fetch(new Request(worker.baseUrl + url.pathname + url.search, request))
				},
				(origin) =>
					withChrome(chrome, async (browser, version) => {
						Object.assign(task.meta, { browserVersion: version })
						const { evaluate, send } = browser
						const button = (label: string) =>
							`[...document.querySelectorAll("button")].find(button => button.textContent.trim() === ${JSON.stringify(label)})`
						const click = (label: string) =>
							until(
								() =>
									evaluate<boolean>(`(() => {
										const button = ${button(label)};
										if (!button || button.disabled) return false;
										button.click();
										return true;
									})()`),
								label,
							)
						const body = "document.body?.innerText ?? ''"
						const sessionPath = "/sessions/" + id
						const shows = (text: string) =>
							until(() => evaluate<boolean>(`(${body}).includes(${JSON.stringify(text)})`), text)
						await send("Page.navigate", { url: origin + sessionPath })
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await until(
							() =>
								evaluate<boolean>(
									`location.pathname === ${JSON.stringify(sessionPath)} && document.querySelector('textarea[aria-label="Message"]') !== null`,
								),
							"the signed-in session detail",
						).catch(async (error: unknown) => {
							const outcome = await evaluate<string>(`location.pathname + "\\n" + (${body})`)
							throw new Error(outcome, { cause: error })
						})
						await sessionInterruptionJourney({
							baseUrl: worker.baseUrl,
							model: fakeOpenAI,
							sessionId: id,
							send: async (text) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const field = document.querySelector('textarea[aria-label="Message"]');
											if (!field || field.disabled) return false;
											field.focus();
											return true;
										})()`),
									"message composer",
								)
								await send("Input.insertText", { text })
								await click("Send")
							},
							interrupt: async () => {
								await click("Interrupt")
							},
							observePreview: async () => {
								await shows(interruptedPreview)
								assert.equal(
									await evaluate<boolean>(`(() => {
										const preview = [...document.querySelectorAll('[aria-label="Session transcript"] > li')]
											.find(row => row.textContent.includes(${JSON.stringify(interruptedPreview)}))
										return !!preview && !preview.querySelector('button[aria-label^="Copy"]')
									})()`),
									true,
									"An unfinished preview has no copy action",
								)
							},
							observeCleared: async () => {
								await until(
									() =>
										evaluate<boolean>(
											`!(${body}).includes(${JSON.stringify(interruptedPreview)}) && !(${button("Interrupt")})`,
										),
									"the interrupted preview and control to clear",
								)
							},
						})
						await shows(completedReply)
						await send("Page.reload")
						await until(
							() =>
								evaluate<boolean>(
									`(${body}).split(${JSON.stringify(completedReply)}).length === 2 && !(${body}).includes(${JSON.stringify(interruptedPreview)})`,
								),
							"one saved follow-up and no interrupted preview after reloading",
						)
					}),
				TEST_API_KEY,
			)
		} finally {
			await worker.stop()
			await fakeOpenAI.close()
			await fakeGitHub.close()
		}
	},
)
