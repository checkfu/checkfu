import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"goes to sign-in without a leave question when a restored form's session has ended",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const key = "ck_dashboard_ended_session_fixture"
		await withDashboard(
			async () => Response.json({ data: [], next_page: null }),
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { evaluate, onEvent, send, reload } = browser
					const questions: Array<unknown> = []
					await send("Page.navigate", { url: origin + "/environments/new" })
					await enterDashboardKey(browser, key)
					await evaluate<void>(`document.querySelector('button[type="submit"]').click()`)
					await until(
						() =>
							evaluate<boolean>(`(() => {
								const name = document.getElementById("environment-name")
								name?.focus()
								return name !== null && document.activeElement === name
							})()`),
						"the environment form after sign-in",
					)
					await send("Input.insertText", { text: "Unsaved environment" })

					onEvent("Page.javascriptDialogOpening", (question) => questions.push(question))
					const reloading = reload()
					await until(() => questions.length === 1, "the question before a reload")
					await send("Page.handleJavaScriptDialog", { accept: false })
					await reloading
					expect(await evaluate<string>(`document.getElementById("environment-name").value`)).toBe(
						"Unsaved environment",
					)

					expect(
						await evaluate<number>(
							`fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)`,
						),
					).toBe(204)
					await evaluate<void>(
						`void window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`,
					)
					await until(
						async () =>
							questions.length > 1 ||
							(await evaluate<boolean>(
								`location.pathname === "/sign-in" && new URLSearchParams(location.search).get("redirect") === "/environments/new"`,
							)),
						"sign-in with the link of the form",
					)
					expect(questions).toHaveLength(1)
				}),
			key,
		)
	},
)
