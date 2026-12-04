import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"corrects repository setup and saves pasted GitHub URLs in a Session and an Automation",
	{ timeout: 75_000, tags: ["acceptance", "browser-repository-setup"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						await owner.waitForPending(
							await owner.agents.create({ name: "Project reviewer", model: "fixture" }),
						)
						await owner.waitForPending(await owner.environments.create({ name: "Workspace" }))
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
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const button = (label: string) =>
									`Array.from(document.querySelectorAll("button")).find(
										(button) => button.textContent.trim() === ${JSON.stringify(label)}
									)`
								const field = (label: string) =>
									`Array.from(document.querySelectorAll("label")).find(
										(label) => label.textContent.trim() === ${JSON.stringify(label)}
									)?.control`
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												const element = ${button(label)};
												if (!element || element.disabled) return false;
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
												if (!control) return false;
												control.focus();
												control.select();
												return true;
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
												if (!checkout) return false;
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
									expect(await evaluate<boolean>(`${button(submit)}?.disabled === true`)).toBe(true)
									expect(writes(resource)).toHaveLength(0)
									await fill("Repository URL", pastedUrl)
									await fill("Branch name", expected.checkout.name)
									await fill("Mount path", expected.mount_path)
									await until(
										() => evaluate<boolean>(`${button(submit)}?.disabled === false`),
										`save enabled for the pasted repository URL in ${resource}`,
										5000,
									)
									await click(submit)
								}
								await send("Page.navigate", { url: origin + "/sessions/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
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
								await send("Page.navigate", { url: origin + "/automations/new" })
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
