import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openSessionContext, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"corrects repository setup and preserves the intended branch, commit, and access",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						await owner.agents.create({ name: "Project reviewer", model: "fixture" })
						await owner.environments.create({ name: "Workspace" })
						const expected = {
							type: "github_repository",
							url: "https://github.com/example/project",
							checkout: { type: "branch", name: "release/next" },
							mount_path: "/workspace/review",
						}
						const writes = (resource: "sessions" | "automations") =>
							apiRequests.filter(
								(request) =>
									request.method === "POST" && new URL(request.url).pathname === `/v1/${resource}`,
							)
						const pending = Promise.withResolvers<void>()
						let refreshing = false
						let delayedCheck = false
						const delayed: typeof fetch = async (input, init) => {
							if (
								refreshing &&
								new URL(new Request(input, init).url).pathname === "/v1/auth/verify"
							) {
								delayedCheck = true
								await pending.promise
							}
							return apiFetch(input, init)
						}
						await withDashboard(delayed, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const control = (label: string, selector = "button") =>
									`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(
										(element) => element.textContent.trim() === ${JSON.stringify(label)}
									)`
								const field = (label: string) =>
									`Array.from(document.querySelectorAll("label")).find(
										(label) => label.textContent.trim() === ${JSON.stringify(label)}
									)?.control`
								const click = (label: string, selector = "button") =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												const element = ${control(label, selector)};
												if (!element || element.matches(":disabled") || element.closest("[inert]")) return false;
												element.click();
												return true;
											})()`),
										label,
									)
								const fill = async (label: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const control = ${field(label)};
												if (!control || control.matches(":disabled") || control.closest("[inert]")) return false;
												control.focus();
												control.select();
												return document.activeElement === control;
											})()`),
										label,
									)
									await send("Input.insertText", { text: value })
								}
								const chooseBranch = () =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												const checkout = ${field("Checkout")};
												if (!checkout || checkout.matches(":disabled") || checkout.closest("[inert]")) return false;
												checkout.value = "branch";
												checkout.dispatchEvent(new Event("change", { bubbles: true }));
												return true;
											})()`),
										"repository checkout",
									)
								const errorNear = (label: string, fragment: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												const control = ${field(label)};
												const ids = (control?.getAttribute("aria-describedby") ?? "").split(" ");
												return ids.some((id) =>
													document.getElementById(id)?.textContent.includes(${JSON.stringify(fragment)})
												);
											})()`),
										`the correction on ${label}`,
									)
								const checkRepository = async (
									resource: "sessions" | "automations",
									submit: string,
									pastedUrl: string,
								) => {
									await click("Repository")
									await fill("Repository URL", expected.url + "/tree/release")
									await chooseBranch()
									await errorNear("Branch name", "Enter a branch name.")
									await fill("Branch name", "release..next")
									await fill("Mount path", "/tmp/review")
									await errorNear("Repository URL", "Choose a branch under Checkout.")
									await errorNear("Branch name", "Enter a valid Git branch name.")
									await errorNear("Mount path", "under /workspace")
									expect(await evaluate<boolean>(`${control(submit)}?.disabled === true`)).toBe(
										true,
									)
									expect(writes(resource)).toHaveLength(0)
									await fill("Repository URL", pastedUrl)
									await fill("Branch name", expected.checkout.name)
									await fill("Mount path", expected.mount_path)
									await until(
										() => evaluate<boolean>(`${control(submit)}?.disabled === false`),
										`save enabled for the pasted repository URL in ${resource}`,
										5000,
									)
									await click(submit)
								}
								await send("Page.navigate", { url: origin + "/sessions/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openSessionContext(evaluate)
								await checkRepository("sessions", "Start session", expected.url + ".git")
								const session = await until(
									async () => (await owner.sessions.list()).data[0],
									"the saved Session",
								)
								expect((await owner.sessions.retrieve(session.id)).resources).toEqual([
									expect.objectContaining(expected),
								])
								expect(writes("sessions")).toHaveLength(1)
								expect(await writes("sessions")[0]?.json()).toMatchObject({ resources: [expected] })
								const openSavedSession = (id: string) =>
									until(
										() =>
											evaluate<boolean>(
												`location.pathname === ${JSON.stringify(`/sessions/${id}`)}`,
											),
										"the saved Session in the dashboard",
									)
								await openSavedSession(session.id)
								await click("Sessions", "#dashboard-navigation a")
								await click("New session", "main a")
								await openSessionContext(evaluate)
								// The draft is editable during verification. Start from a writable page so the
								// visibility change asks for a new check instead of joining one already in flight.
								await until(
									() =>
										evaluate<boolean>(`${control("Start session")}?.matches(":enabled") === true`),
									"the verified Session form before the workspace access refresh",
								)
								refreshing = true
								await evaluate<void>(`(() => {
									for (const value of ["hidden", "visible"]) {
										Object.defineProperty(document, "visibilityState", { configurable: true, value })
										document.dispatchEvent(new Event("visibilitychange"))
									}
									Reflect.deleteProperty(document, "visibilityState")
								})()`)
								try {
									await until(
										async () =>
											delayedCheck &&
											(await evaluate<boolean>(
												'document.body.innerText.includes("Checking workspace access")',
											)),
										"the workspace access refresh",
									)
									expect(
										await evaluate<boolean>(`(${control("Start session")}).matches(":disabled")`),
									).toBe(true)
									await click("Repository")
									await until(
										() => evaluate<boolean>(`Boolean(${field("Repository URL")})`),
										"Repository URL during refresh",
									)
								} finally {
									refreshing = false
									pending.resolve()
								}
								const originalRepo = "https://github.com/example/private-notes"
								const originalToken = "local-fixture-private-repository-token"
								const firstCommit = "f".repeat(40)
								const nextCommit = "0123456789".repeat(4)
								await fill("Repository URL", originalRepo + ".git")
								await fill("Repository access token", originalToken)
								await fill("Repository URL", `${originalRepo}/blob/${firstCommit}/README.md#L2`)
								await until(
									() =>
										evaluate<boolean>(`(${field("Repository URL")})?.value === ${JSON.stringify(originalRepo)} &&
										(${field("Checkout")})?.value === "commit" &&
										(${field("Commit ID")})?.value === ${JSON.stringify(firstCommit)}`),
									"the full file permalink to select its precise commit",
								)
								expect(
									await evaluate<boolean>(
										`(${field("Repository access token")})?.value === ${JSON.stringify(originalToken)}`,
									),
								).toBe(true)
								await fill("Repository URL", `${expected.url}/commit/${nextCommit}?diff=split`)
								await until(
									() =>
										evaluate<boolean>(`(${field("Repository URL")})?.value === ${JSON.stringify(expected.url)} &&
										(${field("Commit ID")})?.value === ${JSON.stringify(nextCommit)}`),
									"the other repository’s commit with its own access",
								)
								expect(await evaluate<string>(`(${field("Repository access token")})?.value`)).toBe(
									"",
								)
								const pinned = {
									type: "github_repository",
									url: expected.url,
									checkout: { type: "commit", sha: nextCommit },
								}
								await click("Start session")
								const pinnedSession = await until(
									async () =>
										(await owner.sessions.list()).data.find(({ id }) => id !== session.id),
									"the Session from the commit link",
								)
								expect((await owner.sessions.retrieve(pinnedSession.id)).resources).toEqual([
									expect.objectContaining(pinned),
								])
								expect(writes("sessions")).toHaveLength(2)
								expect(await writes("sessions")[1]?.clone().json()).toMatchObject({
									resources: [pinned],
								})
								expect((await writes("sessions")[1]?.text())?.includes("authorization_token")).toBe(
									false,
								)
								await openSavedSession(pinnedSession.id)
								await click("Automations", "#dashboard-navigation a")
								await click("New automation", "main a")
								await fill("Name", "Review project")
								await fill("Message", "Summarize pending changes.")
								await click("On demand")
								await click("Resources and credentials")
								await checkRepository("automations", "Create automation", expected.url + "/")
								const automation = await until(
									async () => (await owner.automations.list()).data[0],
									"the saved Automation",
								)
								expect((await owner.automations.retrieve(automation.id)).resources).toEqual([
									expect.objectContaining(expected),
								])
								expect(writes("automations")).toHaveLength(1)
								expect(await writes("automations")[0]?.json()).toMatchObject({
									resources: [expected],
								})
							}),
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
