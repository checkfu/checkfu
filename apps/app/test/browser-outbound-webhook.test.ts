import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
	makeAssistantReply,
	makePiDurableTestLayer,
	TEST_API_KEY,
	TEST_RUNTIME,
} from "../../api/test/helpers/ApiHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"sends and inspects test webhook deliveries in Chrome and recovers the history after a lost reply",
	{ timeout: 60_000, tags: ["acceptance", "browser-outbound-webhook"] },
	async () => {
		assert.ok(chrome)
		const target = "https://hooks.example.com/private-route?key=synthetic-key"
		let status = 204
		const received: Array<number> = []
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Ready", 1, 1),
			{
				webhookSender: {
					send: () =>
						Effect.sync(() => {
							received.push(status)
							return { kind: "response" as const, status }
						}),
				},
			},
		)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const runWithApi = Effect.runPromiseWith(yield* Effect.context<never>())
				yield* Effect.promise(async () => {
					const fetchApi: typeof fetch = (input, init) => {
						const request =
							typeof input === "object" && "method" in input ? input : new Request(input, init)
						return runWithApi(
							apiFetch.pipe(
								Effect.provideService(
									HttpServerRequest.HttpServerRequest,
									HttpServerRequest.fromWeb(request),
								),
								Effect.provideService(RuntimeContext, TEST_RUNTIME),
								Effect.map(HttpServerResponse.toWeb),
							),
						)
					}
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: fetchApi,
					})
					try {
						const endpoint = await owner.waitForPending(
							await owner.webhooks.create({
								url: target,
								description: "Reading list receiver",
								event_types: ["session.status_idled"],
							}),
						)
						const path = "/webhooks/" + endpoint.id
						let lost = false
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const response = await fetchApi(request)
							if (
								!lost &&
								response.ok &&
								request.method === "POST" &&
								new URL(request.url).pathname === "/v1" + path + "/test"
							) {
								lost = true
								await response.body?.cancel()
								return Response.json(
									{ error: { type: "service_unavailable", message: "Reply lost." } },
									{ status: 503 },
								)
							}
							return response
						}
						await withDashboard(
							dashboardFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const click = (selector: string, label: string) =>
										until(
											() =>
												evaluate<boolean>(`
									[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
										if (control.disabled || control.getClientRects().length === 0 ||
											(${JSON.stringify(label)} !== "" && control.textContent.trim() !== ${JSON.stringify(label)})) return false;
										control.click();
										return true;
									})
								`),
											label || selector,
										)
									const openLink = (href: string) => click(`a[href="${href}"]`, "")
									const see = (text: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.body.innerText.includes(${JSON.stringify(text)})`,
												),
											text,
										)
									await send("Page.navigate", { url: origin + "/sessions" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("button", "Sign in")
									await openLink("/webhooks")
									await openLink(path)
									await click("button", "Send test delivery")
									await see("Check delivery history before sending another test.")
									const list = () => owner.webhooks.deliveries.list(endpoint.id)
									const first = await until(
										async () => (await list()).data.find(({ status }) => status === "succeeded"),
										"the persisted successful test",
									)
									expect(first).toMatchObject({ event_type: "webhook.test", last_http_status: 204 })
									expect(received).toEqual([204])
									await click("button", "Refresh deliveries")
									await openLink(path + "/deliveries/" + first.id)
									await see("Accepted by receiver")
									await openLink(path)

									status = 302
									await click("button", "Send test delivery")
									await see("Receiver redirected the request")
									await see("Disabled after a redirect")
									const failed = (await list()).data.find(({ id }) => id !== first.id)
									assert.ok(failed)
									expect(failed).toMatchObject({
										event_type: "webhook.test",
										status: "failed",
										last_http_status: 302,
									})
									expect(await evaluate<string>("location.pathname")).toBe(
										path + "/deliveries/" + failed.id,
									)
									expect(await evaluate<string>("document.body.innerText")).not.toMatch(
										/private-route|synthetic-key/,
									)
									await openLink(path)
									await see("Status Disabled after a redirect")
									expect(
										await evaluate<boolean>(
											`[...document.querySelectorAll("button")].some(button => button.textContent.trim() === "Send test delivery")`,
										),
									).toBe(false)
									expect(received).toEqual([204, 302])
								}),
							TEST_API_KEY,
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	},
)
