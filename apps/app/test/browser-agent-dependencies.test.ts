import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"shows changes to saved Skill and subagent versions before starting the reviewed Agent",
	{ timeout: 65_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const instructions = (text: string) => ({
							path: "SKILL.md",
							content: `---\nname: reading-order\ndescription: Review a reading list.\n---\n\n${text}\n`,
						})
						const skill = await owner.artifacts.create({
							name: "Reading order",
							files: [instructions("Keep the original order.")],
						})
						const reviewer = await owner.agents.create({
							name: "List reviewer",
							model: "gpt-4o-mini",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const skills = (version: number) => [
							{ type: "skill" as const, artifact_id: skill.id, version },
						]
						const subagents = (version: number) => ({
							max_concurrent: 2,
							agents: [{ agent_id: reviewer.id, version }],
						})
						const agent = await owner.agents.create({
							name: "Reading assistant",
							model: "gpt-4o-mini",
							skills: skills(1),
							subagents: subagents(1),
						})
						await owner.artifacts.versions.create(skill.id, {
							version: 1,
							files: [instructions("Order the titles alphabetically.")],
						})
						await owner.agents.update(reviewer.id, { version: 1, system: "Check for duplicates." })
						await owner.agents.update(agent.id, { version: 1, skills: skills(2) })
						await owner.agents.update(agent.id, { version: 2, subagents: subagents(2) })
						for (const [version, skillVersion, reviewerVersion] of [
							[1, 1, 1],
							[2, 2, 1],
							[3, 2, 2],
						] as const) {
							expect(await owner.agents.retrieve(agent.id, { version })).toMatchObject({
								version,
								skills: skills(skillVersion),
								subagents: subagents(reviewerVersion),
							})
						}
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, link } = connectionControls(browser)
								const detail = `${origin}/agents/${agent.id}`
								const compare = (from: number, to: number) =>
									send("Page.navigate", { url: `${detail}?version=${from}&compare=${to}` })
								const changed = (label: string) =>
									until(
										() =>
											evaluate<Array<string> | undefined>(`(() => {
										const rows = [...document.querySelectorAll('table[aria-label="Agent version comparison"] tbody tr')];
										if (!rows.some(row => row.cells[0]?.innerText === ${JSON.stringify(label)})) return;
										return rows.map(row => [...row.cells].map(cell => cell.innerText));
									})()`),
										`the ${label} comparison row`,
										8000,
									)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await compare(1, 2)
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								expect(await changed("Skills")).toEqual([
									["Skills", `${skill.id} · v1`, `${skill.id} · v2`],
								])
								expect(await link(`${skill.id} · v1`)).toBe(
									`${origin}/artifacts/${skill.id}?version=1`,
								)
								await compare(2, 3)
								expect(await changed("Subagents")).toEqual([
									[
										"Subagents",
										`Up to 2 at once\n${reviewer.id} · v1`,
										`Up to 2 at once\n${reviewer.id} · v2`,
									],
								])
								expect(await link(`${reviewer.id} · v1`)).toBe(
									`${origin}/agents/${reviewer.id}?version=1`,
								)
								expect(
									await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
								).toBe(true)
								await compare(1, 2)
								await changed("Skills")
								await click("Start session", "main a")
								await click("Start session", "main button")
								const saved = await until(
									async () => (await owner.sessions.list()).data[0],
									"the started Session",
								)
								expect(await owner.sessions.retrieve(saved.id)).toMatchObject({
									agent: { id: agent.id, version: 1 },
									environment_id: environment.id,
									resources: skills(1),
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
