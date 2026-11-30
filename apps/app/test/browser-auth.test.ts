import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"handles deep links and preserves a draft while checking dashboard access in Chrome",
	{ timeout: 75_000, tags: ["acceptance", "browser-dashboard-auth"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const key = "ck_dashboard_auth_fixture"
		await withDashboard(
			async () => Response.json({ data: [], next_page: null }),
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }) => {
					const holdSessionCheck = async (trigger: string) => {
						await evaluate<void>(`(() => {
							window.finishSessionCheck = undefined
							window.sessionCheckStatus = undefined
							const fetch = window.fetch.bind(window)
							window.fetch = async (input, init) => {
								if (input !== "/auth/session") return fetch(input, init)
								window.fetch = fetch
								const status = await new Promise(resolve => { window.finishSessionCheck = resolve })
								const response = status === undefined ? await fetch(input, init) : new Response(null, { status })
								window.sessionCheckStatus = response.status
								return response
							}
							${trigger}
						})()`)
						await until(
							() => evaluate<boolean>(`typeof window.finishSessionCheck === "function"`),
							"a pending session recheck",
						)
					}

					await send("Page.navigate", { url: origin + "/sessions/%" })
					await until(
						() =>
							evaluate<boolean>(`document.querySelector("h1")?.textContent === "Page not found"`),
						"the malformed-link message",
					)
					expect(await evaluate<string>(`document.querySelector("#root a")?.pathname`)).toBe(
						"/sessions",
					)

					const destination = "/sessions/sess_return?details=true#end"
					await send("Page.navigate", { url: origin + destination })
					await until(
						() =>
							evaluate<boolean>(
								`location.pathname === "/sign-in" && !!document.querySelector('input[name="key"]')`,
							),
						"the sign-in form",
					)
					expect(
						await evaluate<string>(`new URLSearchParams(location.search).get("redirect")`),
					).toBe(destination)
					await evaluate<void>(`document.querySelector('input[name="key"]').focus()`)
					await send("Input.insertText", { text: key })
					await evaluate<void>(`document.querySelector('button[type="submit"]').click()`)
					await until(
						() =>
							evaluate<boolean>(
								`location.pathname + location.search + location.hash === ${JSON.stringify(destination)}`,
							),
						"the original deep link",
					)

					await send("Page.navigate", { url: origin + "/agents/new" })
					const draft = "Operations draft"
					await until(
						() => evaluate<boolean>(`!!document.getElementById("agent-name")`),
						"the agent name field",
					)
					await evaluate<void>(`document.getElementById("agent-name").focus()`)
					await send("Input.insertText", { text: draft })
					await evaluate<void>(
						`void (window.originalDraftField = document.getElementById("agent-name"))`,
					)
					await holdSessionCheck(`
						window.dispatchEvent(new Event("offline"))
						window.dispatchEvent(new Event("online"))
					`)
					expect(
						await evaluate<boolean>(
							`document.getElementById("agent-name") === window.originalDraftField`,
						),
					).toBe(true)
					expect(await evaluate<string>(`document.getElementById("agent-name")?.value`)).toBe(draft)
					await evaluate<void>(`window.finishSessionCheck(503)`)
					await until(
						() =>
							evaluate<boolean>(
								`document.body.innerText.includes("Could not reach the dashboard (503).")`,
							),
						"a retryable recheck failure",
					)
					expect(await evaluate<string>(`document.getElementById("agent-name")?.value`)).toBe(draft)
					await holdSessionCheck(`
						Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Try again").click()
					`)
					await evaluate<void>(`window.finishSessionCheck()`)
					await until(
						() =>
							evaluate<boolean>(
								`window.sessionCheckStatus === 204 && !document.body.innerText.includes("Could not reach the dashboard")`,
							),
						"a successful session retry",
					)
					expect(await evaluate<string>(`document.getElementById("agent-name")?.value`)).toBe(draft)

					expect(
						await evaluate<number>(
							`fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)`,
						),
					).toBe(204)
					await holdSessionCheck(`document.querySelector('nav a[href="/integrations"]').click()`)
					expect(
						await evaluate<boolean>(
							`location.pathname === "/integrations" && document.querySelector("main").innerText.includes("Checking session") && !document.getElementById("incoming-automation-id")`,
						),
					).toBe(true)
					await evaluate<void>(`void (window.finishAbandonedCheck = window.finishSessionCheck)`)
					await holdSessionCheck(`history.back()`)
					const checkingAgent = `location.pathname === "/agents/new" && document.querySelector("main").innerText.includes("Checking session") && !document.getElementById("agent-name")`
					expect(await evaluate<boolean>(checkingAgent)).toBe(true)
					await evaluate<void>(`window.finishAbandonedCheck()`)
					await until(
						() => evaluate<boolean>(`window.sessionCheckStatus === 401`),
						"the abandoned session check settling",
					)
					expect(await evaluate<boolean>(checkingAgent)).toBe(true)
					await evaluate<void>(`window.finishSessionCheck()`)
					await until(
						() =>
							evaluate<boolean>(
								`location.pathname === "/sign-in" && new URLSearchParams(location.search).get("redirect") === "/agents/new"`,
							),
						"sign-in after revisiting a previously authorized page with an expired session",
					)
					expect(
						await evaluate<boolean>(
							`performance.getEntriesByType("resource").some(entry => new URL(entry.name).pathname === "/auth/deployment")`,
						),
					).toBe(false)
				}),
			key,
		)
	},
)
