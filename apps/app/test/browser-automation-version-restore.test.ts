import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"restores a published version in Chrome and publishes it as a new revision",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const first = {
							name: "First inventory workflow",
							start: "done",
							nodes: { done: { type: "end", result: "Originally ready" } },
						} as const
						const automation = await client.automations.create(first)
						const second = await client.automations.update(automation.id, {
							name: "Current inventory workflow",
							start: "done",
							nodes: { done: { type: "end", result: "Latest response" } },
						})
						expect(second.revision).toBe(2)
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, text } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Version history")
								await click("View version")
								await text("First inventory workflow · Revision 1")
								await click("Restore as draft")
								await text("Use revision 1 for a new draft based on revision 2.")
								await click("Create draft")
								await text("Restored to Draft workflow.")
								expect(await client.automations.retrieve(automation.id)).toMatchObject({
									name: second.name,
									revision: 2,
								})
								await click("Open draft", "a")
								await text("Restored from version 1. Based on version 2.")
								await click("Publish draft")
								await text("Published version 3.")
							}),
						)
						expect(await client.automations.retrieve(automation.id)).toMatchObject({
							...first,
							revision: 3,
							run_count: 0,
						})
						expect(await client.automations.retrieveVersion(automation.id, 2)).toMatchObject({
							name: second.name,
							nodes: { done: { result: "Latest response" } },
						})
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"saves, reopens and publishes a workflow that follows a named Agent profile",
	{ timeout: 90_000, tags: ["acceptance"] },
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
						const agent = await owner.agents.create({ name: "Reports", model: "gpt-4o-mini" })
						const environment = await owner.environments.create({ name: "Review" })
						await owner.agents.createProfile(agent.id, { name: "stable", version: 1 })
						const selector = { type: "agent", id: agent.id, profile: "stable" } as const
						const automation = await owner.automations.create({
							name: "Reports workflow",
							agent: selector,
							environment_id: environment.id,
							start: "done",
							nodes: { done: { type: "end", result: "Original" } },
							run_budget_micro_usd: 5_000_000,
						})
						const saves: Array<unknown> = []
						const dashboardFetch: typeof fetch = async (input, init) => {
							const req = new Request(input, init)
							if (
								req.method === "PUT" &&
								new URL(req.url).pathname === `/v1/automations/${automation.id}/draft`
							) {
								const body = await req.clone().json()
								const res = await apiFetch(req)
								saves.push({ body, status: res.status })
								return res
							}
							return apiFetch(req)
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, fill, text } = connectionControls(browser)
								const url = `${origin}/automations/${automation.id}`
								await browser.send("Page.navigate", { url })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Draft workflow")
								await click("Create draft")
								await click("Edit workflow YAML")
								await fill(
									"#workflow-yaml",
									JSON.stringify({
										start: "done",
										nodes: { done: { type: "end", result: "Reviewed" } },
									}),
								)
								await click("Save draft")
								await until(() => Promise.resolve(saves.length === 1), "the draft response")
								expect(saves).toEqual([
									{
										status: 200,
										body: expect.objectContaining({
											definition: expect.objectContaining({ agent: selector }),
										}),
									},
								])
								await text("Draft based on version 1.")
								await browser.send("Page.navigate", { url })
								await click("Draft workflow")
								await text("Draft based on version 1.")
								await click("Publish draft")
								await text("Published version 2.")
							}),
						)
						const published = await owner.automations.retrieve(automation.id)
						expect(published).toMatchObject({
							revision: 2,
							agent: { id: agent.id, profile: "stable", version: 1 },
							nodes: { done: { result: "Reviewed" } },
						})
						expect(published).not.toHaveProperty("run_budget_micro_usd")
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
