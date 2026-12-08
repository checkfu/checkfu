import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openSessionContext, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"finds an older Artifact in its catalog and mounts that exact Skill from Session setup",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					const owner = yield* Effect.acquireRelease(
						Effect.sync(
							() =>
								new Checkfu({
									dangerouslyAllowBrowser: true,
									baseURL: "https://api.test",
									apiKey: TEST_API_KEY,
									fetch: apiFetch,
								}),
						),
						(client) => Effect.promise(() => client.close()),
					)
					yield* Effect.promise(async () => {
						const name = "Café %_! Reading guide"
						const instructions = "Compare the three book summaries."
						const artifact = await owner.artifacts.create({
							name,
							files: [
								{
									path: "SKILL.md",
									content: `---\nname: reading-guide\ndescription: Review book summaries.\n---\n\n${instructions}`,
								},
							],
						})
						const decoy = await owner.artifacts.create({
							name: "Café ABC Reading guide",
							files: [{ path: "notes.txt", content: "A separate reading list." }],
						})
						await owner.agents.create({ name: "Reading assistant", model: "gpt-4o-mini" })
						await owner.environments.create({ name: "Library" })
						const forward: typeof fetch = (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (request.method === "GET" && url.pathname === "/v1/artifacts") {
								url.searchParams.set("limit", "1")
								return apiFetch(new Request(url, request))
							}
							return apiFetch(request)
						}
						await withDashboard(forward, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, fill, text } = connectionControls(browser)
								const term = "cafe\u0301 %_!"
								const catalogPath = `/artifacts?${new URLSearchParams({ name: term })}`
								const artifactPath = `/artifacts/${artifact.id}?${new URLSearchParams({ from: catalogPath })}`
								const rows = () =>
									evaluate<ReadonlyArray<string>>(
										`Array.from(document.querySelectorAll('main tbody a'), link => link.getAttribute('href'))`,
									)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + "/artifacts" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									async () => (await rows())[0] === `/artifacts/${decoy.id}`,
									"the newest Artifact",
								)
								expect(await rows()).toEqual([`/artifacts/${decoy.id}`])
								await fill("#catalog-name-search", `  ${term}  `)
								await click("Search")
								await until(
									async () => (await rows())[0] === artifactPath,
									"the saved Skill from an earlier page",
								)
								expect(await rows()).toEqual([artifactPath])
								expect(
									new URL(await evaluate<string>("location.href")).searchParams.get("name"),
								).toBe(term)
								await click(name, "a")
								await click("SKILL.md", "a")
								await text(instructions)
								await click("Create link")
								await text("Link ready for v1")
								await click("Artifacts", 'main nav[aria-label="Breadcrumb"] a')
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.id === ${JSON.stringify(artifact.id)}`,
										),
									"focus returned to the matching Artifact in the filtered catalog",
								)
								expect(await rows()).toEqual([artifactPath])
								expect(
									await evaluate<string>("document.querySelector('#catalog-name-search').value"),
								).toBe(term)
								expect(
									await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
								).toBe(true)

								await send("Page.navigate", { url: origin + "/sessions/new" })
								await fill("#session-task", "Review the reading list.")
								await openSessionContext(evaluate)
								await click("Skill")
								expect(
									await evaluate<boolean>(
										`!!document.querySelector('main select option[value=${JSON.stringify(artifact.id)}]')`,
									),
								).toBe(false)
								await click("Find Artifact by name")
								const finder = 'main section[aria-label="Find Artifact by name"]'
								await fill(`${finder} input`, term)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Enter",
									code: "Enter",
									text: "\r",
									windowsVirtualKeyCode: 13,
								})
								await click(`${name} v1`)
								await until(
									() =>
										evaluate<boolean>(
											`[...document.querySelectorAll('main select')].some(select => select.value === ${JSON.stringify(artifact.id)})`,
										),
									"the exact Skill selected in the Session draft",
								)
								expect((await owner.sessions.list()).data).toEqual([])
								await click("Start session")
								const session = await until(
									async () => (await owner.sessions.list()).data[0],
									"the saved Session",
								)
								expect((await owner.sessions.retrieve(session.id)).resources).toEqual([
									expect.objectContaining({ type: "skill", artifact_id: artifact.id, version: 1 }),
								])
								await text("Echo: Review the reading list.")
							}),
						)
					})
				}),
			),
		)
	},
)
