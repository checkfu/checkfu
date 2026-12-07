import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"distinguishes open workspaces, memories, vaults and webhook deliveries by their tab titles",
	{ timeout: 75_000, tags: ["acceptance"] },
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
						await owner.agents.create({ name: "Reading assistant", model: "gpt-4o-mini" })
						const first = await owner.environments.create({ name: "Reading room" })
						const second = await owner.environments.create({ name: "Map room" })
						const vault = await owner.vaults.create({ display_name: "Catalog access" })
						const store = await owner.memoryStores.create({ name: "Reading notes" })
						const entry = await owner.memoryStores.memories.create(store.id, {
							path: "/notes/maps.md",
							content: "Catalog the river maps.",
						})
						const webhook = await owner.webhooks.create({
							description: "Reading notifications",
							event_types: ["session.status_idled"],
							url: "https://hooks.example.com/reading",
						})
						const delivery = await owner.webhooks.test(webhook.id)
						const environmentPath = `/environments/${first.id}`
						const storePath = `/memory-stores/${store.id}`
						const webhookPath = `/webhooks/${webhook.id}`
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const titleAt = async (
									evaluate: typeof browser.evaluate,
									heading: string,
									title: string,
								) => {
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main h1")?.textContent.trim() === ${JSON.stringify(heading)}`,
											),
										`the ${heading} page`,
									)
									await until(
										() =>
											evaluate<boolean>(
												`document.title === ${JSON.stringify(title + " · Checkfu")}`,
											),
										`the ${title} browser tab title`,
									)
								}
								const follow = (evaluate: typeof browser.evaluate, path: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const link = [...document.querySelectorAll("main a")].find(item => item.getAttribute("href") === ${JSON.stringify(path)})
											if (!link) return false
											link.click()
											return true
										})()`),
										`the ${path} link`,
									)

								await browser.send("Page.navigate", { url: origin + "/environments" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await browser.evaluate<void>(
									'document.querySelector("button[type=submit]").click()',
								)
								await follow(browser.evaluate, environmentPath)
								await titleAt(browser.evaluate, first.name, first.name)

								const other = await browser.openTab(`${origin}/environments/${second.id}`)
								await titleAt(other.evaluate, second.name, second.name)
								expect(await browser.evaluate<string>("document.title")).toBe(
									"Reading room · Checkfu",
								)

								const open = (path: string) => other.send("Page.navigate", { url: origin + path })
								await open(storePath)
								await titleAt(other.evaluate, store.name, store.name)
								await follow(other.evaluate, `${storePath}/memories/${entry.id}`)
								await titleAt(other.evaluate, entry.path, `${entry.path} · ${store.name}`)
								await follow(other.evaluate, storePath)
								await titleAt(other.evaluate, store.name, store.name)

								await open(`/vaults/${vault.id}`)
								await titleAt(other.evaluate, vault.display_name, vault.display_name)
								await open(webhookPath)
								await titleAt(other.evaluate, "hooks.example.com", "Reading notifications")
								await follow(other.evaluate, `${webhookPath}/deliveries/${delivery.id}`)
								const [prefix] = delivery.id.split("_", 1)
								await titleAt(
									other.evaluate,
									"Webhook delivery",
									`Webhook delivery ${prefix}_…${delivery.id.slice(-7)}`,
								)
								await follow(other.evaluate, webhookPath)
								await titleAt(other.evaluate, "hooks.example.com", "Reading notifications")

								await open("/sessions/new")
								await titleAt(other.evaluate, "New session", "New session")
								await browser.send("Page.bringToFront")
								await titleAt(browser.evaluate, first.name, first.name)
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
