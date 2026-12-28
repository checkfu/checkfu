import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"changes the painted dashboard palette and keeps the selected theme after reload",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify the production dashboard palette.")
		await withDashboard(
			async () => Response.json({ data: [], next_page: null }),
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { evaluate, send, reload } = browser
					const palette = () =>
						evaluate<{ background: string; sidebar: string; text: string } | null>(`(() => {
							const sidebar = document.querySelector("aside")
							if (!sidebar) return null
							const body = getComputedStyle(document.body)
							return { background: body.backgroundColor, sidebar: getComputedStyle(sidebar).backgroundColor, text: body.color }
						})()`)
					const seeFooterIcons = (theme: "dark" | "light") =>
						until(
							() =>
								evaluate<boolean>(`(() => {
							const controls = document.querySelectorAll('button[aria-label="Switch to ${theme} theme"], button[aria-label="Sign out"]')
							return controls.length === 2 && [...controls].every(control => {
								const bounds = control.querySelector('svg')?.getBBox()
								return bounds?.width > 0 && bounds.height > 0
							})
						})()`),
							"the theme and sign-out controls have painted icons",
						)
					const switchTheme = (theme: string) =>
						evaluate(
							`document.querySelector(${JSON.stringify(`button[aria-label="Switch to ${theme} theme"]`)}).click()`,
						)

					await send("Page.navigate", { url: origin + "/sessions" })
					await enterDashboardKey(browser, "ck_dashboard_auth_fixture")
					await evaluate(`document.querySelector('button[type="submit"]').click()`)
					const light = await until(palette, "the signed-in light palette")
					await seeFooterIcons("dark")
					await switchTheme("dark")
					const dark = await until(async () => {
						const current = await palette()
						return current !== null &&
							current.background !== light.background &&
							current.sidebar !== light.sidebar &&
							current.text !== light.text
							? current
							: undefined
					}, "dark page, sidebar and text colors")
					await reload()
					await until(
						async () => JSON.stringify(await palette()) === JSON.stringify(dark),
						"the saved dark colors after reloading the dashboard",
					)
					await seeFooterIcons("light")
					await switchTheme("light")
					await until(
						async () => JSON.stringify(await palette()) === JSON.stringify(light),
						"the original light colors after switching back",
					)
				}),
			"ck_dashboard_auth_fixture",
		)
	},
)

it.skipIf(!required && !chrome)(
	"handles deep links and preserves a draft while checking dashboard access in Chrome",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const key = "ck_dashboard_auth_fixture"
		let apiRequests = 0
		await withDashboard(
			async () => {
				apiRequests += 1
				return Response.json({ data: [], next_page: null })
			},
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { evaluate, send } = browser
					const currentPath = () =>
						evaluate<string>("location.pathname + location.search + location.hash")
					const holdSessionCheck = async (trigger: string) => {
						await evaluate<void>(`(() => {
							window.finishSessionCheck = undefined
							window.sessionCheckStatus = undefined
							const fetch = window.fetch.bind(window)
							window.fetch = async (input, init) => {
								if (input !== "/auth/session") return fetch(input, init)
								window.fetch = fetch
								const status = await new Promise(resolve => { window.finishSessionCheck = resolve })
								const response = status === undefined ? await fetch(input, init) : new Response(null, { status, headers: { "x-should-retry": "false" } })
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
					const initialCheck = await send("Page.addScriptToEvaluateOnNewDocument", {
						source: `(() => {
								const request = window.fetch.bind(window)
								window.fetch = async (input, init) => {
									if (input === "/auth/session") {
										window.fetch = request
										await new Promise(resolve => { window.releaseInitialCheck = resolve })
									}
									return request(input, init)
								}
							})()`,
					})
					assert.ok(typeof initialCheck?.identifier === "string")
					await send("Page.navigate", { url: origin + destination })
					await until(
						() =>
							evaluate<boolean>(`(() => {
								const status = document.querySelector('[role="status"]')
								return typeof window.releaseInitialCheck === "function"
									&& status?.textContent === "Checking session…"
									&& status.getClientRects().length > 0
							})()`),
						"a visible progress indicator while the initial session check is held",
					)
					await send("Page.removeScriptToEvaluateOnNewDocument", {
						identifier: initialCheck.identifier,
					})
					expect(apiRequests).toBe(0)
					await evaluate<void>("window.releaseInitialCheck()")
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
					const submitSignIn = () =>
						evaluate<void>(`(() => {
							const submit = document.querySelector('button[type="submit"]')
							submit.focus()
							submit.click()
						})()`)
					const sessionStatus = () =>
						evaluate<number>(
							`fetch("/auth/session", { cache: "no-store" }).then(response => response.status)`,
						)
					const replaceKey = async (value: string) => {
						await evaluate<void>(`document.getElementById("sign-in-key").select()`)
						await enterDashboardKey(browser, value)
					}
					for (const [entry, error] of [
						["    ", "Enter your deployment API key."],
						["x".repeat(4200), "That entry is too long. Paste only the API key."],
						[
							"ck_wrong_deployment_fixture",
							"That key was not accepted. Use the deployment’s root key or an active key tied to a workspace member. Service keys cannot sign in.",
						],
					] as const) {
						await replaceKey(entry)
						await submitSignIn()
						await until(
							() =>
								evaluate<boolean>(
									`document.getElementById("sign-in-key-error")?.textContent === ${JSON.stringify(error)}`,
								),
							error,
						)
						expect(await sessionStatus()).toBe(401)
					}
					await until(
						() =>
							evaluate<boolean>(`(() => {
								const key = document.getElementById("sign-in-key")
								return document.activeElement === key && key?.getAttribute("aria-invalid") === "true" &&
									key.getAttribute("aria-describedby")?.includes("sign-in-key-error")
							})()`),
						"keyboard focus and the announced key error",
					)
					expect(
						await evaluate<boolean>(`(() => {
							const help = document.querySelector("details summary")
							if (!help || help.textContent !== "Find your API key" || help.parentElement.open) return false
							help.focus()
							return document.activeElement === help
						})()`),
					).toBe(true)
					await send("Input.dispatchKeyEvent", {
						type: "keyDown",
						text: "\r",
						key: "Enter",
						code: "Enter",
						windowsVirtualKeyCode: 13,
					})
					await send("Input.dispatchKeyEvent", {
						type: "keyUp",
						key: "Enter",
						code: "Enter",
						windowsVirtualKeyCode: 13,
					})
					expect(
						await evaluate<string>(`document.querySelector("details[open]").innerText`),
					).toContain("A service key can call the API but cannot sign in to the dashboard.")
					expect(
						await evaluate<ReadonlyArray<string>>(`
							[...document.querySelectorAll("details[open] code")].map(code => code.textContent)
						`),
					).toEqual([
						"checkfu deploy",
						"api_key",
						"deploy/stages/<stage>/.env",
						"CHECKFU_API_KEY",
						"~/.config/checkfu",
						String.raw`%APPDATA%\checkfu`,
						"CHECKFU_CONFIG_DIR",
						"$XDG_CONFIG_HOME/checkfu",
					])
					expect(await sessionStatus()).toBe(401)
					expect(apiRequests).toBe(0)
					expect(await evaluate<string>("location.pathname")).toBe("/sign-in")
					expect(
						await evaluate<string>(`new URLSearchParams(location.search).get("redirect")`),
					).toBe(destination)

					await replaceKey(key)
					await evaluate<void>(`(() => {
						const request = window.fetch.bind(window)
						window.fetch = async (input, init) => {
							if (input !== "/auth/sign-in") return request(input, init)
							window.fetch = request
							await new Promise(resolve => { window.releaseSignIn = resolve })
							return request(input, init)
						}
					})()`)
					await submitSignIn()
					await until(
						() =>
							evaluate<boolean>(
								`typeof window.releaseSignIn === "function" && document.querySelector('button[type="submit"]').disabled`,
							),
						"the pending sign-in",
					)
					await evaluate<void>(`document.getElementById("sign-in-key").select()`)
					await send("Input.insertText", { text: "ck_other_workspace" })
					expect(
						await evaluate<boolean>(
							`document.getElementById("sign-in-key").value === ${JSON.stringify(key)}`,
						),
					).toBe(true)
					await evaluate<void>("window.releaseSignIn()")
					await until(async () => (await currentPath()) === destination, "the original deep link")
					expect(await sessionStatus()).toBe(204)

					await evaluate<void>("history.back()")
					const previousPath = await until(async () => {
						const path = await currentPath()
						return path !== destination && path
					}, "the previous browser history entry")
					expect(previousPath).toBe("/sessions/%")
					await evaluate<void>("history.forward()")
					await until(
						async () => (await currentPath()) === destination,
						"the deep link after Forward",
					)
					expect(await sessionStatus()).toBe(204)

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
					await holdSessionCheck(
						`document.querySelector('nav[aria-label="Main"] a[href="/integrations?view=catalog"]').click()`,
					)
					expect(
						await evaluate<boolean>(
							`location.pathname === "/integrations" && document.querySelector("main").innerText.includes("Checking session") && !document.getElementById("integration-search")`,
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

it.skipIf(!required && !chrome)(
	"keeps a restored dashboard concealed until its session is confirmed",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const key = "ck_dashboard_restore_fixture"
		const destination = "/agents/new?from=history#draft"
		const methods: Array<string> = []
		await withDashboard(
			async (input, init) => {
				methods.push(new Request(input, init).method)
				return Response.json({ data: [], next_page: null })
			},
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { evaluate, send } = browser
					const installProbe = () =>
						evaluate<void>(`(() => {
							const fetch = window.fetch.bind(window)
							window.restoreRequests = []
							window.fetch = (input, init) => input === "/auth/session"
								? new Promise(resolve => window.restoreRequests.push({
									signal: init?.signal,
									finish: (status) => resolve(status === undefined ? fetch(input) : new Response(null, { status })),
								}))
								: fetch(input, init)
							window.restoreFetch = () => { window.fetch = fetch }
						})()`)
					const pageshow = (persisted: boolean) =>
						evaluate<void>(
							`void window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: ${String(persisted)} }))`,
						)
					const requests = () => evaluate<number>(`window.restoreRequests.length`)
					const waitForRequests = (count: number) =>
						until(async () => (await requests()) >= count, "the restored session request")
					const concealed = () =>
						evaluate<boolean>(
							`getComputedStyle(document.getElementById("root")).display === "none"`,
						)
					const draft = "Saved only in this tab"
					const draftRetained = () =>
						evaluate<boolean>(
							`document.getElementById("agent-name") === window.draftField && window.draftField.value === ${JSON.stringify(draft)}`,
						)

					await send("Page.navigate", { url: origin + destination })
					await enterDashboardKey(browser, key)
					await installProbe()
					await pageshow(true)
					expect(await requests()).toBe(0)
					expect(await concealed()).toBe(false)
					await evaluate<void>(
						`window.restoreFetch(); document.querySelector('button[type="submit"]').click()`,
					)
					await until(
						() => evaluate<boolean>(`!!document.getElementById("agent-name")`),
						"the agent editor after sign-in",
					)
					await evaluate<void>(
						`window.draftField = document.getElementById("agent-name"); window.draftField.focus()`,
					)
					await send("Input.insertText", { text: draft })
					await installProbe()
					await pageshow(false)
					expect(await requests()).toBe(0)
					expect(await concealed()).toBe(false)

					await pageshow(true)
					await pageshow(true)
					await waitForRequests(1)
					expect(await requests()).toBe(1)
					expect(await concealed()).toBe(true)
					await evaluate<void>(`window.restoreRequests[0].finish()`)
					await until(
						async () => !(await concealed()),
						"successful revalidation to show the editor",
					)
					expect(await draftRetained()).toBe(true)

					await pageshow(true)
					await until(
						() =>
							evaluate<boolean>(
								`window.restoreRequests[1]?.signal?.aborted === true && document.body.innerText.includes("Try again")`,
							),
						"a stalled session check to time out and offer a retry",
						12_000,
					)
					expect(await concealed()).toBe(true)
					await evaluate<void>(
						`(() => {
							const button = document.getElementById("restore-retry")
							button.focus()
							button.click()
						})()`,
					)
					expect(await requests()).toBe(3)
					expect(
						await evaluate<boolean>(
							`document.activeElement === document.getElementById("restore-retry")`,
						),
					).toBe(true)
					await evaluate<void>(`window.restoreRequests[1].finish(204)`)
					expect(await concealed()).toBe(true)
					await evaluate<void>(`window.restoreRequests[2].finish()`)
					await until(async () => !(await concealed()), "a retry to show the same editor")
					expect(await draftRetained()).toBe(true)
					expect(await evaluate<boolean>(`document.activeElement === window.draftField`)).toBe(true)

					await pageshow(true)
					await waitForRequests(4)
					await evaluate<void>(
						`void window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))`,
					)
					expect(await evaluate<boolean>(`window.restoreRequests[3]?.signal?.aborted`)).toBe(true)
					await evaluate<void>(`window.restoreRequests[3].finish(204)`)
					expect(await concealed()).toBe(true)

					expect(
						await evaluate<number>(
							`fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)`,
						),
					).toBe(204)
					await pageshow(true)
					await waitForRequests(5)
					await evaluate<void>(`window.restoreRequests[4].finish()`)
					await until(
						() =>
							evaluate<boolean>(
								`location.pathname === "/sign-in" && new URLSearchParams(location.search).get("redirect") === ${JSON.stringify(destination)}`,
							),
						"sign-in with the original restored link",
					)

					await enterDashboardKey(browser, key)
					await evaluate<void>(`document.querySelector('button[type="submit"]').click()`)
					await until(
						() => evaluate<boolean>(`!!document.getElementById("agent-name")`),
						"the editor after signing in again",
					)
					await installProbe()
					await pageshow(true)
					await waitForRequests(1)
					await evaluate<void>(
						`window.dispatchEvent(new Event("offline")); window.dispatchEvent(new Event("online"))`,
					)
					await waitForRequests(2)
					await evaluate<void>(`window.restoreRequests[1].finish(401)`)
					await until(
						() =>
							evaluate<boolean>(
								`location.pathname === "/sign-in" && !document.getElementById("root").hidden && !!document.getElementById("sign-in-key")`,
							),
						"the in-page sign-in while the restored check was held",
					)
					expect(await evaluate<boolean>(`window.restoreRequests[0].signal.aborted`)).toBe(true)
					await evaluate<void>(`window.restoreRequests[0].finish(204)`)
					expect(await evaluate<boolean>(`document.getElementById("session-restore").hidden`)).toBe(
						true,
					)

					await send("Page.navigate", { url: origin + destination })
					await until(
						() => evaluate<boolean>(`!!document.getElementById("agent-name")`),
						"the editor in a fresh document",
					)
					let assetBlocked = false
					browser.onEvent("Network.loadingFailed", (params) => {
						if (params && typeof params === "object" && "blockedReason" in params) {
							assetBlocked ||= params.blockedReason === "inspector"
						}
					})
					await send("Network.enable")
					await send("Network.setBlockedURLs", { urls: [origin + "/assets/*"] })
					await pageshow(true)
					await until(() => assetBlocked, "Chrome to block loading the deferred recovery module")
					expect(await concealed()).toBe(true)
					expect(await evaluate<boolean>(`document.body.innerText.includes("Reload page")`)).toBe(
						true,
					)
					await send("Network.setBlockedURLs", { urls: [] })
					await evaluate<void>(`document.getElementById("restore-reload").click()`)
					await until(
						() =>
							evaluate<boolean>(
								`!!document.getElementById("agent-name") && !document.getElementById("root").hidden && performance.getEntriesByType("navigation")[0]?.type === "reload"`,
							),
						"the fallback to reload the original editor",
					)
					expect(
						await evaluate<string>(`location.pathname + location.search + location.hash`),
					).toBe(destination)
				}),
			key,
		)
		expect(methods.every((method) => method === "GET")).toBe(true)
	},
)

it.skipIf(!required && !chrome).each([
	{ read: "historical manifest", version: 1 },
	{ read: "latest file", version: undefined },
])(
	"returns to the selected Artifact after a 401 on the $read",
	{ timeout: 75_000, tags: ["acceptance"] },
	async ({ version }) => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const key = "ck_artifact_auth_fixture"
		const id = "art_fixture"
		const path = "reports/today + notes.txt"
		const date = "2026-11-29T00:00:00.000Z"
		const file = {
			type: "artifact_file",
			path,
			size: 12,
			content_type: "text/plain",
			sha256: "a".repeat(64),
		}
		const fallback = { ...file, path: "reports/other.txt" }
		const unavailable = { ...file, path: "reports/unavailable.txt" }
		const slowFile = { ...file, path: "reports/slow.txt" }
		const records = [file, fallback, unavailable, slowFile]
		const artifact = {
			id,
			type: "artifact",
			name: "Published reports",
			version: 2,
			made_from: null,
			file_count: records.length,
			total_bytes: records.length * file.size,
			files: records,
			created_at: date,
			updated_at: date,
		}
		const old = {
			type: "artifact_version",
			artifact_id: id,
			version: 1,
			file_count: 1,
			files: [file],
			total_bytes: 12,
			made_from: null,
			created_at: date,
		}
		const resource = `/v1/artifacts/${id}`
		const triggering =
			version === undefined ? `${resource}/versions/2/file` : `${resource}/versions/1`
		const query = new URLSearchParams({
			...(version === undefined ? {} : { version: String(version) }),
			path,
		})
		const destination = `/artifacts/${id}?${query}`
		const preview = version === undefined ? "Latest notes" : "Historical notes"
		const release = Promise.withResolvers<void>()
		let slowRequested = false
		const resolveSlow = Promise.withResolvers<void>()
		const methods: Array<string> = []
		const urls: Array<string> = []
		let selectedReads = 0
		await withDashboard(
			async (input, init) => {
				const request = new Request(input, init)
				const url = new URL(request.url)
				const { pathname } = url
				urls.push(pathname + url.search)
				if (pathname.startsWith(resource)) {
					methods.push(request.method)
				}
				if (
					pathname === triggering &&
					(version !== undefined || url.searchParams.get("file") === path)
				) {
					selectedReads += 1
					if (selectedReads === 1) {
						await release.promise
						return Response.json(
							{
								type: "error",
								error: { type: "authentication_error", message: "Session expired." },
								request_id: "req_expired",
							},
							{ status: 401 },
						)
					}
				}
				if (pathname === resource) {
					return Response.json(artifact)
				}
				if (pathname === `${resource}/versions/1`) {
					return Response.json(old)
				}
				if (pathname.endsWith("/file")) {
					const requested = url.searchParams.get("file")
					if (requested === slowFile.path) {
						slowRequested = true
						await resolveSlow.promise
						return Response.json(
							{
								type: "error",
								error: { type: "authentication_error", message: "Old selection expired." },
								request_id: "req_old_selection",
							},
							{ status: 401 },
						)
					}
					if (requested === fallback.path || requested === unavailable.path) {
						const missing = requested === fallback.path
						return Response.json(
							{
								type: "error",
								error: {
									type: missing ? "not_found_error" : "service_unavailable",
									message: missing ? "File is missing." : "Preview is temporarily unavailable.",
								},
								request_id: "req_preview",
							},
							{ status: missing ? 404 : 503 },
						)
					}
					return Response.json({
						...file,
						type: "artifact_file",
						encoding: "utf8",
						content: preview,
					})
				}
				return Response.json({ data: [], next_page: null })
			},
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { evaluate, send, errors } = browser
					const signIn = async () => {
						await enterDashboardKey(browser, key)
						await evaluate<void>(`document.querySelector('button[type="submit"]').click()`)
					}
					const redirect = () =>
						evaluate<string>(
							`location.pathname === "/sign-in" && new URLSearchParams(location.search).get("redirect")`,
						)
					await send("Page.navigate", { url: origin + destination })
					await signIn()
					try {
						await until(() => selectedReads === 1, `the selected read ${triggering}`, 6000).catch(
							async (error: unknown) => {
								const visible = await evaluate<string>(
									"location.href + ' ' + document.body.innerText",
								)
								throw new Error(
									`No selection read. Requests: ${urls.join(", ")}. Page: ${visible}. Errors: ${errors.join(" / ")}`,
									{ cause: error },
								)
							},
						)
						await until(
							() =>
								evaluate<boolean>(`document.querySelector("main").innerText.includes("Loading…")`),
							"the pending selected Artifact read",
						)
					} finally {
						release.resolve()
					}
					expect(await until(redirect, "sign-in after the selected Artifact read")).toBe(
						destination,
					)
					await signIn()
					await until(
						() =>
							evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(destination)} &&
						document.querySelector("main pre")?.textContent === ${JSON.stringify(preview)}`),
						"the exact Artifact selection after authentication",
					)
					expect(selectedReads).toBe(2)
					if (version === undefined) {
						const openFile = (name: string) =>
							evaluate<void>(`[...document.querySelectorAll("main a")]
							.find(link => link.textContent === ${JSON.stringify(name)}).click()`)
						const seen = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`document.querySelector("main").innerText.includes(${JSON.stringify(text)})`,
									),
								text,
							)
						await openFile(fallback.path)
						await seen("File is missing.")
						await openFile(unavailable.path)
						await seen("Preview is temporarily unavailable.")
						let slowRequestId: string | undefined
						let slowFinished = false
						const requestId = (params: unknown) =>
							typeof params === "object" &&
							params !== null &&
							"requestId" in params &&
							typeof params.requestId === "string"
								? params.requestId
								: undefined
						browser.onEvent("Network.requestWillBeSent", (params) => {
							if (typeof params !== "object" || params === null || !("request" in params)) {
								return
							}
							const { request } = params
							if (
								typeof request !== "object" ||
								request === null ||
								!("url" in request) ||
								typeof request.url !== "string"
							) {
								return
							}
							const url = new URL(request.url)
							if (
								url.pathname.endsWith(triggering) &&
								url.searchParams.get("file") === slowFile.path
							) {
								slowRequestId = requestId(params)
							}
						})
						const finished = (params: unknown) => {
							if (slowRequestId !== undefined && requestId(params) === slowRequestId) {
								slowFinished = true
							}
						}
						browser.onEvent("Network.loadingFailed", finished)
						browser.onEvent("Network.loadingFinished", finished)
						await send("Network.enable")
						await openFile(slowFile.path)
						try {
							await until(() => slowRequested, "the slow preview request")
							await openFile(path)
							await seen(preview)
						} finally {
							resolveSlow.resolve()
						}
						await until(() => slowFinished, "Chrome to finish or cancel the old preview request")
						expect(
							await evaluate<boolean>(`new Promise(resolve => requestAnimationFrame(() =>
								requestAnimationFrame(() => resolve(
									location.pathname === ${JSON.stringify(`/artifacts/${id}`)} &&
									new URLSearchParams(location.search).get("path") === ${JSON.stringify(path)} &&
									!new URLSearchParams(location.search).has("version") &&
									document.querySelector("main pre")?.textContent === ${JSON.stringify(preview)},
								)),
							))`),
						).toBe(true)
						expect(await redirect()).toBe(false)
					}
					expect(methods.every((method) => method === "GET")).toBe(true)
				}),
			key,
		)
	},
)
