import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { verifyWebhookSignature } from "@checkfu/sdk/WebhookVerification"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import type { WebhookHttpRequest } from "../../api/src/Webhooks/WebhookDeliveryEngine.ts"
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
const decodeCreation = Schema.decodeUnknownSync(
	Schema.Struct({ id: Schema.String, signing_secret: Schema.String }),
)

it.skipIf(!required && !chrome)(
	"recovers webhook setup, destination changes and secret rotation after lost replies in Chrome",
	{
		timeout: 60_000,
		tags: ["acceptance"],
	},
	async () => {
		assert.ok(chrome)
		const target = "https://hooks.example.com/private-route?key=synthetic-key"
		const movedTarget = "https://events.example.org/new-receiver?key=synthetic-next"
		let status = 204
		const received: Array<{ readonly status: number; readonly request: WebhookHttpRequest }> = []
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Ready", 1, 1),
			{
				webhookSender: {
					send: (request) =>
						Effect.sync(() => {
							received.push({ status, request })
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
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: fetchApi,
					})
					try {
						const creations: Array<{
							readonly body: unknown
							readonly key: string | null
							readonly status: number
							readonly receipt: ReturnType<typeof decodeCreation> | null
						}> = []
						const rotations: Array<{
							readonly key: string | null
							readonly receipt: ReturnType<typeof decodeCreation> | null
						}> = []
						let lost = false
						let resumeRequests = 0
						let webhookReads = 0
						const destinationUpdates: Array<unknown> = []
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const pathname = new URL(request.url).pathname
							if (request.method === "POST" && /^\/v1\/webhooks\/[^/]+$/u.test(pathname)) {
								destinationUpdates.push(await request.clone().json())
								if (destinationUpdates.length === 1) {
									return Response.json(
										{
											error: { type: "invalid_request", message: "Receiver setup is incomplete." },
										},
										{ status: 400 },
									)
								}
								const response = await fetchApi(request)
								expect(response.ok).toBe(true)
								await response.body?.cancel()
								return Response.json(
									{ error: { type: "service_unavailable", message: "Destination reply lost." } },
									{ status: 503 },
								)
							}
							if (request.method === "POST" && pathname === "/v1/webhooks") {
								const body: unknown = await request.clone().json()
								const response = await fetchApi(request)
								creations.push({
									body,
									key: request.headers.get("idempotency-key"),
									status: response.status,
									receipt: response.ok ? decodeCreation(await response.clone().json()) : null,
								})
								if (!response.ok || creations.length !== 1) {
									return response
								}
								await response.body?.cancel()
								return Response.json(
									{ error: { type: "service_unavailable", message: "Setup reply lost." } },
									{ status: 503 },
								)
							}
							if (
								request.method === "POST" &&
								/^\/v1\/webhooks\/[^/]+\/rotate_secret$/u.test(pathname)
							) {
								const key = request.headers.get("idempotency-key")
								if (rotations.length === 1) {
									rotations.push({ key, receipt: null })
									return Response.json(
										{ error: { type: "rate_limit_error", message: "Try again shortly." } },
										{ status: 429 },
									)
								}
								const response = await fetchApi(request)
								rotations.push({
									key,
									receipt: response.ok ? decodeCreation(await response.clone().json()) : null,
								})
								if (response.ok && rotations.length === 1) {
									await response.body?.cancel()
									return Response.json(
										{ error: { type: "service_unavailable", message: "Rotation reply lost." } },
										{ status: 503 },
									)
								}
								return response
							}
							const response = await fetchApi(request)
							if (
								request.method === "GET" &&
								/^\/v1\/webhooks\/[^/]+$/u.test(pathname) &&
								response.ok
							) {
								webhookReads++
							}
							if (
								request.method === "POST" &&
								/^\/v1\/webhooks\/[^/]+\/resume$/u.test(pathname) &&
								response.ok
							) {
								resumeRequests += 1
								await response.body?.cancel()
								return Response.json(
									{ error: { type: "service_unavailable", message: "Resume reply lost." } },
									{ status: 503 },
								)
							}
							if (
								!lost &&
								response.ok &&
								request.method === "POST" &&
								/^\/v1\/webhooks\/[^/]+\/test$/u.test(pathname)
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
									const fill = async (selector: string, text: string) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const input = document.querySelector(${JSON.stringify(selector)});
												if (!input || input.disabled) return false;
												input.focus();
												input.select();
												return document.activeElement === input;
											})()`),
											selector,
										)
										await send("Input.insertText", { text })
									}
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
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.matches('main h1') && document.activeElement.textContent.trim() === 'Webhooks'`,
											),
										"focus on the Webhooks page heading",
									)
									await click("button", "Add webhook")
									const focusDestination = () =>
										until(
											() =>
												evaluate<boolean>(`document.activeElement?.id === 'webhook-destination'`),
											"the destination field to receive focus on opening registration",
										)
									await focusDestination()
									await click("button", "Cancel")
									await until(
										() =>
											evaluate<boolean>(
												`!document.querySelector('form[aria-label="Add webhook"]') && document.activeElement?.textContent.trim() === 'Add webhook'`,
											),
										"focus to return to Add webhook after canceling registration",
									)
									expect(creations).toEqual([])
									await click("button", "Add webhook")
									await focusDestination()
									await fill("#webhook-destination", "http://hooks.example.com/checkfu")
									await see("Enter a public HTTPS URL.")
									await fill("#webhook-description", "Reading list receiver")
									await click("summary", "Events (choose at least one)")
									await click("label", "session.status_idled")
									expect(
										await evaluate<boolean>(
											`[...document.querySelectorAll("button")].some(button =>
											button.textContent.trim() === "Create webhook" && button.disabled)`,
										),
									).toBe(true)
									expect((await owner.webhooks.list()).data).toEqual([])
									await fill("#webhook-destination", target)
									await click("button", "Create webhook")
									await see("Retry to recover the same webhook.")
									const [commit] = creations
									assert.ok(commit?.key && commit.receipt)
									expect((await owner.webhooks.list()).data.map(({ id }) => id)).toEqual([
										commit.receipt.id,
									])
									await send("Network.clearBrowserCookies")
									expect(
										await evaluate<number>('fetch("/auth/session").then(reply => reply.status)'),
									).toBe(401)
									await click("button", "Retry setup")
									await see("Your session expired.")
									expect(creations[1]?.status).toBe(401)
									expect((await owner.webhooks.list()).data.map(({ id }) => id)).toEqual([
										commit.receipt.id,
									])
									const signInPath = await evaluate<string>(`(() => {
										const link = [...document.querySelectorAll("a")].find(link => link.textContent === "Sign in (new tab)");
										return link?.target === "_blank" && link.rel.includes("noopener") ? link.getAttribute("href") : "";
									})()`)
									expect(signInPath).toBe("/sign-in")
									await evaluate<void>(`(() => {
										const fetch = window.fetch.bind(window);
										window.fetch = async (...args) => {
											const result = await fetch(...args);
											if (args[0] === "/auth/session") {
												window.webhookSessionRecheck = result.status;
												window.fetch = fetch;
											}
											return result;
										};
										})()`)
									const signIn = await browser.openTab(origin + signInPath)
									await send("Page.bringToFront")
									await evaluate<void>(`(() => {
										const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
										for (const value of ["hidden", "visible"]) {
											Object.defineProperty(document, "visibilityState", { configurable: true, value });
											document.dispatchEvent(new Event("visibilitychange"));
										}
										if (visibility) Object.defineProperty(document, "visibilityState", visibility);
										else Reflect.deleteProperty(document, "visibilityState");
									})()`)
									await until(
										() => evaluate<boolean>("window.webhookSessionRecheck === 401"),
										"the original tab's signed-out session recheck",
									)
									expect(
										await evaluate<boolean>(`location.pathname === "/webhooks" &&
										document.querySelector("#webhook-destination")?.disabled === true`),
									).toBe(true)
									await signIn.send("Page.bringToFront")
									await enterDashboardKey(signIn, TEST_API_KEY)
									await signIn.evaluate<void>(
										`document.querySelector('button[type="submit"]').click()`,
									)
									await until(
										async () =>
											(await evaluate<number>(
												'fetch("/auth/session").then(reply => reply.status)',
											)) === 204,
										"the original tab's renewed session",
									)
									await send("Page.bringToFront")
									expect(
										await evaluate<boolean>(`location.pathname === "/webhooks" &&
										document.querySelector("#webhook-destination")?.disabled === true`),
									).toBe(true)
									await click("button", "Retry setup")
									await see("Copy the signing secret before leaving this page.")
									const replay = creations[2]
									assert.ok(replay?.receipt)
									expect(creations).toHaveLength(3)
									expect(creations.every(({ key }) => key === commit.key)).toBe(true)
									expect(
										creations.every(
											({ body }) => JSON.stringify(body) === JSON.stringify(commit.body),
										),
									).toBe(true)
									expect(replay.receipt.id).toBe(commit.receipt.id)
									expect(replay.receipt.signing_secret === commit.receipt.signing_secret).toBe(true)
									expect(
										await evaluate<boolean>(
											`document.querySelector('[aria-label="Webhook created"] code')?.textContent ===
											${JSON.stringify(commit.receipt.signing_secret)}`,
										),
									).toBe(true)
									const endpoint = await owner.webhooks.retrieve(commit.receipt.id)
									expect(endpoint).toMatchObject({
										url: target,
										event_types: ["session.status_idled"],
									})
									expect(endpoint).not.toHaveProperty("signing_secret")
									expect((await owner.webhooks.list()).data.map(({ id }) => id)).toEqual([
										endpoint.id,
									])
									const path = "/webhooks/" + endpoint.id
									await click("a", "Open webhook")
									await see("Status Active")
									expect(
										await evaluate<boolean>(
											`document.body.innerText.includes(${JSON.stringify(commit.receipt.signing_secret)})`,
										),
									).toBe(false)
									await openLink("/webhooks")
									await see("Reading list receiver")
									expect(
										await evaluate<boolean>(
											`document.querySelector('[aria-label="Webhook created"]') !== null`,
										),
									).toBe(false)
									await openLink(path)
									await click("button", "Send test delivery")
									await see("Check delivery history before sending another test.")
									const list = () => owner.webhooks.deliveries.list(endpoint.id)
									const first = await until(
										async () => (await list()).data.find(({ status }) => status === "succeeded"),
										"the persisted successful test",
									)
									expect(first).toMatchObject({ event_type: "webhook.test", last_http_status: 204 })
									expect(received.map((delivery) => delivery.status)).toEqual([204])
									const [delivered] = received
									assert.ok(delivered)
									expect(delivered.request.url).toBe(target)
									const signature = { secret: commit.receipt.signing_secret }
									const { body, headers } = delivered.request
									expect(await verifyWebhookSignature(body, headers, signature)).toBe(true)
									expect(await verifyWebhookSignature(body + " ", headers, signature)).toBe(false)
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
									expect(received.map((delivery) => delivery.status)).toEqual([204, 302])

									await click("button", "Edit destination")
									await until(
										() =>
											evaluate<boolean>(
												`document.querySelector('#webhook-destination')?.value === ${JSON.stringify(target)}`,
											),
										"the saved destination in the editor",
									)
									await fill("#webhook-destination", "http://events.example.org/receiver")
									await see("Enter a public HTTPS URL.")
									expect(
										await evaluate<boolean>(
											`document.querySelector('form[aria-label="Edit destination"] button[type="submit"]')?.disabled === true`,
										),
									).toBe(true)
									expect(destinationUpdates).toEqual([])
									await fill("#webhook-destination", movedTarget)

									// Another client changes the subscription while the destination draft is open.
									await owner.webhooks.update(endpoint.id, {
										description: "Updated by the operations team",
										event_types: ["session.status_idled", "session.outputs_recorded"],
									})
									await click("button", "Save destination")
									await see("Receiver setup is incomplete.")
									expect((await owner.webhooks.retrieve(endpoint.id)).url).toBe(target)
									expect(
										await evaluate<boolean>(
											`document.querySelector('#webhook-destination')?.value === ${JSON.stringify(movedTarget)}`,
										),
									).toBe(true)
									await click("button", "Save destination")
									await see("Webhook destination saved.")
									await see("events.example.org")
									await see("Status Disabled after a redirect")
									const moved = await owner.webhooks.retrieve(endpoint.id)
									expect(moved).toMatchObject({
										id: endpoint.id,
										url: movedTarget,
										description: "Updated by the operations team",
										event_types: ["session.status_idled", "session.outputs_recorded"],
										status: "disabled_redirect",
										secret_revision: endpoint.secret_revision,
									})
									expect(destinationUpdates).toEqual([{ url: movedTarget }, { url: movedTarget }])
									expect(await evaluate<string>("document.body.innerText")).not.toContain(
										"synthetic-next",
									)
									await openLink("/webhooks")
									await see("events.example.org · Updated by the operations team")
									await openLink(path)
									status = 204
									await click("button", "Resume deliveries")
									await see("Status Active")
									expect(
										await evaluate<boolean>(
											`document.body.innerText.includes("Resume reply lost.")`,
										),
									).toBe(false)
									expect(resumeRequests).toBe(1)
									expect(await owner.webhooks.retrieve(endpoint.id)).toMatchObject({
										status: "active",
										consecutive_failures: 0,
									})
									expect((await list()).data.map(({ id }) => id).sort()).toEqual(
										[first.id, failed.id].sort(),
									)
									await click("button", "Send test delivery")
									await see("Accepted by receiver")
									expect(received.map((delivery) => delivery.status)).toEqual([204, 302, 204])
									const movedDelivery = received[2]
									assert.ok(movedDelivery)
									expect(movedDelivery.request.url).toBe(movedTarget)
									expect(
										await verifyWebhookSignature(
											movedDelivery.request.body,
											movedDelivery.request.headers,
											signature,
										),
									).toBe(true)
									await openLink(path)
									const signingSection = 'section[aria-label="Signing secret"]'
									await click(`${signingSection} button`, "Rotate signing secret")
									expect(rotations.length).toBe(0)
									await click(`${signingSection} button`, "Rotate and reveal")
									await see(
										"Could not confirm the rotation. Retry to recover the same signing secret.",
									)
									const rotated = await owner.webhooks.retrieve(endpoint.id)
									expect(rotated).toMatchObject({
										id: endpoint.id,
										url: movedTarget,
										event_types: moved.event_types,
										status: "active",
										secret_revision: moved.secret_revision + 1,
									})
									expect(rotated).not.toHaveProperty("signing_secret")
									assert.ok(rotated.previous_secret_expires_at)
									expect(Date.parse(rotated.previous_secret_expires_at)).toBeGreaterThan(Date.now())
									expect(rotations.length).toBe(1)
									const operation = rotations[0]
									assert.ok(operation?.key && operation.receipt)
									const newSecret = operation.receipt.signing_secret
									expect(newSecret === signature.secret).toBe(false)
									expect(
										await evaluate<boolean>(
											`document.body.innerText.includes(${JSON.stringify(newSecret)})`,
										),
									).toBe(false)
									await click(`${signingSection} button`, "Retry rotation")
									const throttled = await until(
										() => rotations[1],
										"the throttled rotation request",
									)
									expect(throttled).toEqual({ key: operation.key, receipt: null })
									const retryLabel = await until(
										() =>
											evaluate<string | undefined>(`
											(() => {
												const label = document.querySelector('form[aria-label="Rotate signing secret"] button[type="submit"]')?.textContent?.trim();
												return label === "Rotating…" ? undefined : label;
											})()
										`),
										"the rotation form after throttling",
									)
									expect(retryLabel, "retry stays available after HTTP 429").toBe("Retry rotation")
									expect(await owner.webhooks.retrieve(endpoint.id)).toEqual(rotated)
									await send("Network.clearBrowserCookies")
									await evaluate<void>(`(() => {
										const original = window.fetch.bind(window);
										window.fetch = async (input, init) => {
											const reply = await original(input, init);
											if (input === ${JSON.stringify(`/v1${path}/rotate_secret`)}) {
												window.refusedOriginalRotation = reply.status === 401 &&
													new Headers(init.headers).get("idempotency-key") === ${JSON.stringify(operation.key)};
												window.fetch = original;
											}
											return reply;
										};
									})()`)
									await click(`${signingSection} button`, "Retry rotation")
									await see("Your session expired. Keep this page open.")
									expect(await evaluate<boolean>("window.refusedOriginalRotation === true")).toBe(
										true,
									)
									expect(rotations.length).toBe(2)
									expect(await owner.webhooks.retrieve(endpoint.id)).toEqual(rotated)
									const rotationSignInPath = await evaluate<string>(`(() => {
										const link = document.querySelector('${signingSection} a[target="_blank"][rel~="noopener"]');
										return link?.getAttribute("href") ?? "";
									})()`)
									expect(rotationSignInPath).toBe("/sign-in")
									const rotationSignIn = await browser.openTab(origin + rotationSignInPath)
									await enterDashboardKey(rotationSignIn, TEST_API_KEY)
									await rotationSignIn.evaluate<void>(
										`document.querySelector('button[type="submit"]').click()`,
									)
									await until(
										async () =>
											(await evaluate<number>(
												'fetch("/auth/session").then(reply => reply.status)',
											)) === 204,
										"the renewed rotation tab session",
									)
									await send("Page.bringToFront")
									expect(await evaluate<string>("location.pathname")).toBe(path)
									await click(`${signingSection} button`, "Retry rotation")
									const retriedRotation = await until(
										() => rotations[2],
										"the replayed rotation request",
									)
									expect(retriedRotation.key, "retry uses the original idempotency key").toBe(
										operation.key,
									)
									expect(retriedRotation.receipt?.id).toBe(operation.receipt.id)
									expect(retriedRotation.receipt?.signing_secret === newSecret).toBe(true)
									await see("Signing secret rotated.")
									expect((await browser.pageState()).includes(newSecret)).toBe(false)
									expect(rotations.length).toBe(3)
									expect(await owner.webhooks.retrieve(endpoint.id)).toEqual(rotated)
									expect(
										await evaluate<boolean>(
											`document.querySelector(${JSON.stringify(`${signingSection} code`)})?.textContent === ${JSON.stringify(newSecret)}`,
										),
									).toBe(true)
									await click(`${signingSection} button`, "Done")
									await see("The previous secret works until")
									await send("Page.reload", {})
									await until(
										() =>
											evaluate<boolean>(
												'performance.getEntriesByType("navigation")[0]?.type === "reload"',
											),
										"a fresh dashboard document",
									)
									await see("The previous secret works until")
									expect(
										await evaluate<string>(
											`document.querySelector(${JSON.stringify(`${signingSection} time`)})?.dateTime`,
										),
									).toBe(rotated.previous_secret_expires_at)
									expect(
										await evaluate<boolean>(
											`document.body.innerText.includes(${JSON.stringify(newSecret)})`,
										),
									).toBe(false)
									await click("button", "Send test delivery")
									await see("Accepted by receiver")
									const rotatedDelivery = received[3]
									assert.ok(rotatedDelivery)
									expect(received.map((delivery) => delivery.status)).toEqual([204, 302, 204, 204])
									expect(rotatedDelivery.request.url).toBe(movedTarget)
									for (const options of [signature, { secret: newSecret }]) {
										expect(
											await verifyWebhookSignature(
												rotatedDelivery.request.body,
												rotatedDelivery.request.headers,
												options,
											),
										).toBe(true)
									}
									// Start the browser near the actual expiry, while the real server clock and
									// the stored signing secret remain in the grace period.
									await send("Page.addScriptToEvaluateOnNewDocument", {
										source: `(() => {
											const now = Date.now.bind(Date);
											const offset = ${Date.parse(rotated.previous_secret_expires_at)} - now() - 5000;
											Date.now = () => now() + offset;
										})();`,
									})
									const priorDocument = await evaluate<number>("performance.timeOrigin")
									const readsBeforeGrace = webhookReads
									await send("Page.navigate", { url: origin + path })
									await until(async () => {
										const current = await evaluate<number>("performance.timeOrigin")
										return current !== priorDocument && current
									}, "the document opened before grace expires")
									await see("The previous secret works until")
									const graceDocument = await evaluate<number>("performance.timeOrigin")
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('${signingSection} button')].some(button =>
											button.textContent.trim() === "Rotate signing secret" && !button.disabled)`),
										"rotation to become available when the grace period ends",
										14_000,
									)
									expect(await evaluate<number>("performance.timeOrigin")).toBe(graceDocument)
									expect(webhookReads).toBe(readsBeforeGrace + 2)
									expect(rotations.length).toBe(3)
									expect(await owner.webhooks.retrieve(endpoint.id)).toEqual(rotated)
									await click("button", "Pause deliveries")
									await see("Status Paused")
									expect((await owner.webhooks.retrieve(endpoint.id)).status).toBe("paused")
									expect((await list()).data).toHaveLength(4)
									await click("button", "Delete")
									await see("Delete the webhook to events.example.org?")
									await click("button", "Cancel")
									expect((await owner.webhooks.retrieve(endpoint.id)).status).toBe("paused")
									await click("button", "Delete")
									await click("button", "Delete webhook")
									await see("No webhook endpoints.")
									expect(await evaluate<string>("location.pathname")).toBe("/webhooks")
									expect((await owner.webhooks.list()).data).toEqual([])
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
