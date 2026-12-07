import assert from "node:assert/strict"
import { connectors } from "@checkfu/integrations/connectors"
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
	"keeps custom tool JSON and the connector URL through a lost Agent save",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const posts: Array<{ key: string | null; body: unknown }> = []
						const fetchThrough: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/agents") {
								return apiFetch(request)
							}
							posts.push({
								key: request.headers.get("idempotency-key"),
								body: await request.clone().json(),
							})
							const result = await apiFetch(request)
							if (posts.length !== 1 || !result.ok) {
								return result
							}
							await result.body?.cancel()
							return Response.json(
								{ error: { type: "api_error", message: "The save response was interrupted." } },
								{ status: 502 },
							)
						}
						const name = "Reading room helper"
						const connector = connectors.linear.mcp.url
						const schemaText =
							'{"type":"object","properties":{"title":{"type":"string"}},"required":["title"]}'
						try {
							await withDashboard(
								fetchThrough,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const page = connectionControls(browser)
										await send("Page.navigate", { url: origin + "/agents/new" })
										await enterDashboardKey(browser, TEST_API_KEY)
										await page.click("Sign in")
										await page.text("New agent")
										await page.fill("#agent-name", name)
										await page.fill("#agent-model", "gpt-4o-mini")
										await page.click("Add server")
										await page.choose("-connector", "linear")
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('input[id^=agent-server-][id$=-url]')?.value === ${JSON.stringify(connector)}`,
												),
											"the preset MCP URL",
										)
										await page.click("Add custom tool")
										await page.fill("#agent-custom-tool-0-name", "lookup")
										await page.fill("#agent-custom-tool-0-description", "Look up a supplied title.")
										await page.fill(
											"#agent-custom-tool-0-schema",
											String.raw`{"type":"object","required":["a"],"\u0072equired":["b"]}`,
										)
										await page.text("Duplicate object member")
										expect(
											await evaluate<boolean>(
												`document.querySelector('#agent-custom-tool-0-schema')?.getAttribute('aria-invalid') === 'true' && document.querySelector('main form button[type="submit"]')?.disabled`,
											),
										).toBe(true)
										expect(posts).toHaveLength(0)
										expect((await owner.agents.list()).data).toEqual([])
										await page.fill("#agent-custom-tool-0-schema", schemaText)
										await page.click("Create agent")
										await page.text("The save response was interrupted.")
										const beforeRetry = (await owner.agents.list()).data
										expect(beforeRetry).toHaveLength(1)
										const saved = beforeRetry[0]
										assert.ok(saved)
										expect(
											await evaluate<string>(
												"document.querySelector('#agent-custom-tool-0-schema').value",
											),
										).toBe(schemaText)
										await page.click("Create agent")
										await until(
											() =>
												evaluate<boolean>(
													`location.pathname === ${JSON.stringify(`/agents/${saved.id}`)}`,
												),
											"the Agent saved before the first response was lost",
										)
										expect(posts).toHaveLength(2)
										expect(posts[0]?.key).toBeTruthy()
										expect(posts[1]).toEqual(posts[0])
										expect((await owner.agents.list()).data.map(({ id }) => id)).toEqual([saved.id])
										expect(await owner.agents.retrieve(saved.id, { version: 1 })).toMatchObject({
											name,
											mcp_servers: [{ type: "url", name: "linear", url: connector }],
											tools: expect.arrayContaining([
												expect.objectContaining({
													type: "custom",
													name: "lookup",
													input_schema: JSON.parse(schemaText),
												}),
											]),
										})
									}),
								TEST_API_KEY,
							)
						} finally {
							await owner.close()
						}
					})
				}),
			),
		)
	},
)
