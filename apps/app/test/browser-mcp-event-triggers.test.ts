import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
import { Checkfu } from "@checkfu/sdk"
import { AutomationId } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"authors a signed MCP event recipe, discovers events, maps arguments, delivers signed events, and revokes in Chrome against local Workerd",
	{ timeout: 300_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the managed MCP event trigger browser journey.")
		const origin = "https://mcp.example.com"
		const managedUrl = `${origin}/mcp`
		const uncertainUrl = `${origin}/mcp-uncertain`
		const otherUrl = `${origin}/mcp-other`
		const token = "fixture-browser-mcp-token"

		const calls: Array<{
			readonly url: string
			readonly method: string
			readonly params: Schema.JsonObject | undefined
		}> = []
		const leases = new Map<
			string,
			{ readonly id: string; readonly url: string; readonly secret: string }
		>()
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined

		const sendSigned = (
			lease: { readonly id: string; readonly url: string; readonly secret: string },
			eventId: string,
			payload: unknown,
		) => {
			if (worker === undefined) {
				throw new Error("Worker is not running.")
			}
			const body = JSON.stringify(payload)
			const timestamp = Math.floor(Date.now() / 1000)
			const signature = createHmac("sha256", Buffer.from(lease.secret.slice(6), "base64"))
				.update(`${eventId}.${timestamp}.${body}`)
				.digest("base64")
			return fetch(new URL(new URL(lease.url).pathname, worker.baseUrl), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"webhook-id": eventId,
					"webhook-timestamp": String(timestamp),
					"webhook-signature": `v1,${signature}`,
					"x-mcp-subscription-id": lease.id,
				},
				body,
				signal,
			})
		}

		const proxy = createServer((request, response) => {
			const reply = async () => {
				const rawUrl = request.headers["x-fixture-provider-url"]
				const serverUrl = typeof rawUrl === "string" ? rawUrl : ""
				const body = JSON.parse((await buffer(request)).toString("utf8")) as {
					id: string
					method: string
					params?: {
						name?: string
						arguments?: Schema.JsonObject
						delivery?: { mode: string; url: string; secret?: string }
					}
				}
				calls.push({ url: serverUrl, method: body.method, params: body.params })
				let result: Schema.JsonObject
				switch (body.method) {
					case "server/discover":
						result = { capabilities: { events: {} } }
						break
					case "events/list":
						result = {
							events: [
								{ name: "first.changed", delivery: ["webhook"] },
								{ name: "second.changed", delivery: ["webhook"] },
							],
						}
						break
					case "events/subscribe": {
						if (serverUrl === uncertainUrl) {
							response.writeHead(503, { "content-type": "application/json" })
							response.end(JSON.stringify({ error: "ambiguous write" }))
							return
						}
						const delivery = body.params?.delivery
						if (
							delivery === undefined ||
							typeof delivery.secret !== "string" ||
							!delivery.secret.startsWith("whsec_")
						) {
							throw new Error("Expected signed callback delivery configuration.")
						}
						const lease = {
							id: `lease-${leases.size + 1}`,
							url: delivery.url,
							secret: delivery.secret,
						}
						leases.set(delivery.url, lease)
						const challenge = await sendSigned(lease, `challenge-${calls.length}`, {
							type: "verification",
							challenge: "verify-browser-mcp",
						})
						expect(challenge.status).toBe(200)
						expect(await challenge.json()).toEqual({ challenge: "verify-browser-mcp" })
						result = {
							id: lease.id,
							refreshBefore: new Date(Date.now() + 3_600_000).toISOString(),
							cursor: null,
							truncated: false,
						}
						break
					}
					case "events/unsubscribe":
						if (body.params?.delivery?.url !== undefined) {
							leases.delete(body.params.delivery.url)
						}
						result = {}
						break
					default:
						throw new Error(`Unexpected MCP method: ${body.method}`)
				}
				response.writeHead(200, { "content-type": "application/json" })
				response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))
			}
			void reply().catch(() => {
				if (!response.headersSent) {
					response.writeHead(502).end()
				}
			})
		})

		try {
			proxy.listen(0, "127.0.0.1")
			await once(proxy, "listening")
			const address = proxy.address()
			if (address === null || typeof address === "string") {
				throw new Error("Missing browser MCP fixture port.")
			}
			worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: origin,
				waitForApply: true,
				fixture: {
					config: "apps/api/test/workerd/CatalogConnectionFixture.stack.ts",
					stack: "CatalogConnectionFixture",
					worker: "ApiWorker",
				},
				signal,
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const sdk = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: baseUrl,
				apiKey: TEST_API_KEY,
			})

			const vault = await api.createResource("/v1/vaults", { display_name: "Browser MCP Vault" })
			const credPath = `/v1/vaults/${vault.id}/credentials`
			const makeCred = (displayName: string, targetUrl: string) =>
				api.createResource(credPath, {
					display_name: displayName,
					auth: {
						type: "static_secret",
						token,
						scope: { match: "exact", targets: [targetUrl] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
				})
			const managedCred = await makeCred("Managed MCP Key", managedUrl)
			const uncertainCred = await makeCred("Uncertain MCP Key", uncertainUrl)
			const otherCred = await makeCred("Unrelated MCP Key", otherUrl)

			const forward: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(baseUrl + pathname + search, request))
			}

			let automationId = ""
			await withDashboard(
				forward,
				(dashboardOrigin) =>
					withChrome(chrome, async (browser) => {
						const { evaluate, send } = browser
						const { click, fill, text } = connectionControls(browser)
						const choose = (elementId: string, value: string) =>
							until(
								() =>
									evaluate<boolean>(`(() => {
									const el = document.getElementById(${JSON.stringify(elementId)})
									if (!el || el.disabled) return false
									el.value = ${JSON.stringify(value)}
									if (el.value !== ${JSON.stringify(value)}) return false
									el.dispatchEvent(new Event("change", { bubbles: true }))
									return true
								})()`),
								`choose ${elementId}=${value}`,
							)

						// 1. Create the signed MCP event recipe from the Dashboard recipe gallery
						await send("Page.navigate", { url: `${dashboardOrigin}/automations/new` })
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await click("Start with a recipe", "a")
						await text("Workflow recipes")
						await click("Choose React to a signed MCP event")
						await click("Use recipe")
						await click("Create automation")
						await until(
							() => evaluate<boolean>(`/^\\/automations\\/auto_/.test(location.pathname)`),
							"automation detail route",
						)
						automationId = (await evaluate<string>("location.pathname")).split("/").at(-1) ?? ""
						assert.ok(automationId.startsWith("auto_"))

						// 2. Open Managed MCP events setup on the Automation page
						await click("Edit triggers")
						await text("Managed MCP events")
						await click("Add MCP event trigger")
						await choose("mcp-event-profile", managedUrl)
						await choose("mcp-event-vault", vault.id)

						// Only the credential scoped to managedUrl is eligible
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const el = document.getElementById("mcp-event-credential")
								if (!el) return false
								const values = [...el.options].map(o => o.value)
								return values.includes(${JSON.stringify(managedCred.id)}) && !values.includes(${JSON.stringify(otherCred.id)})
							})()`),
							"scoped credential filtering",
						)
						await choose("mcp-event-credential", managedCred.id)

						// 3. Discover webhook-capable events and map subscribe arguments
						await click("Discover events")
						await choose("mcp-event-name", "first.changed")
						await fill("#mcp-event-arg-inbox", "billing")
						await click("Subscribe to MCP event")

						// 4. Wait for active status via Refresh status and confirm signing material stays in custody
						const mcpSectionContains = (label: string) =>
							evaluate<boolean>(
								`document.querySelector('section[aria-label="Managed MCP events"]')?.innerText.includes(${JSON.stringify(label)}) ?? false`,
							)
						await until(async () => {
							await click("Refresh status")
							return mcpSectionContains("Active")
						}, "Active subscription status")
						expect(await evaluate<boolean>(`document.body.innerText.includes("whsec_")`)).toBe(
							false,
						)

						// Confirm SDK sees the exact subscription with mapped arguments applied upstream
						const listed = await sdk.inboundBindings.listMcpEventSubscriptions({
							automation_id: AutomationId.make(automationId),
						})
						expect(listed.data).toHaveLength(1)
						const activeSub = listed.data[0]
						assert.ok(activeSub)
						expect(activeSub).toMatchObject({
							automation_id: automationId,
							mcp_server_url: managedUrl,
							event: "first.changed",
							status: "active",
						})
						expect(
							calls.find((call) => call.url === managedUrl && call.method === "events/subscribe")
								?.params?.arguments,
						).toEqual({ inbox: "billing" })

						// 5. Deliver a signed MCP event and verify the model-free recipe executes once
						const [activeLease] = [...leases.values()]
						assert.ok(activeLease)
						const delivered = await sendSigned(activeLease, "browser-evt-1", {
							eventId: "browser-evt-1",
							name: "first.changed",
							timestamp: new Date().toISOString(),
							data: { record: "invoice-99" },
							cursor: null,
						})
						expect(delivered.status).toBe(200)
						await expect
							.poll(async () => (await sdk.automations.runs.list(automationId)).data, {
								timeout: 30_000,
							})
							.toMatchObject([
								{
									status: "succeeded",
									session_id: null,
									result: "first.changed: invoice-99",
								},
							])

						// 6. Exercise uncertain status in the UI on the uncertain-only profile
						await click("Add MCP event trigger")
						await choose("mcp-event-profile", uncertainUrl)
						await choose("mcp-event-vault", vault.id)
						await choose("mcp-event-credential", uncertainCred.id)
						await click("Discover events")
						await choose("mcp-event-name", "second.changed")
						await click("Subscribe to MCP event")
						await until(async () => {
							const buttons = await evaluate<number>(
								`[...document.querySelectorAll('section[aria-label="Managed MCP events"] button')].filter(b => b.textContent.trim() === "Refresh status").length`,
							)
							if (buttons >= 1) {
								await evaluate(
									`[...document.querySelectorAll('section[aria-label="Managed MCP events"] button')].filter(b => b.textContent.trim() === "Refresh status").forEach(b => { if (!b.disabled) b.click() })`,
								)
							}
							return mcpSectionContains("Uncertain")
						}, "Uncertain subscription status")

						// 7. Revoke the active subscription through Chrome and verify cleanup & callback refusal
						// The panel runs one status request at a time and ignores a click on a second card until
						// it answers, so each click names the card of the subscription under test.
						const managedCard = (script: string) =>
							evaluate<boolean>(`(() => {
								const title = [...document.querySelectorAll('section[aria-label="Managed MCP events"] strong')].find((el) => el.textContent.trim() === "first.changed")
								const card = title?.parentElement?.parentElement
								if (!card) return false
								const press = (label) => [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === label && !b.disabled)?.click()
								${script}
							})()`)
						await until(
							() =>
								managedCard(
									`if (card.innerText.includes("Revoked")) return true; press("Revoke MCP subscription"); return false`,
								),
							"Revoked subscription status",
						)
						await until(
							() =>
								managedCard(
									`if (card.innerText.includes("Revoked · Cleanup removed")) return true; press("Refresh status"); return false`,
								),
							"Revoked and cleaned up status",
						)

						expect(calls.filter((call) => call.method === "events/unsubscribe")).toHaveLength(1)
						expect(
							(
								await sendSigned(activeLease, "browser-evt-after-revoke", {
									eventId: "browser-evt-after-revoke",
									name: "first.changed",
									timestamp: new Date().toISOString(),
									data: { record: "never" },
									cursor: null,
								})
							).status,
						).toBe(404)
					}),
				TEST_API_KEY,
				baseUrl,
			)
		} finally {
			await worker?.stop()
			await new Promise<void>((resolve) => {
				proxy.close(() => resolve())
			})
		}
	},
)
