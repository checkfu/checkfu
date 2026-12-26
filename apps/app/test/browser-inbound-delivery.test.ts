import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { expect, it } from "vitest"
import "../../api/test/workerd/FailureOutput.ts"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"configures signed endpoints in Chrome, follows a delivered run, rotates a signing secret, and revokes delivery",
	{
		timeout: 420_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		assert.ok(chrome, "Set CHROME_PATH for the incoming endpoint journey.")
		const automationName = "Reading list arrivals"
		const prompt = "Prepare the reading list for review."
		const reply = "The reading list is ready for review."
		const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: reply }))
		const logs: Array<string> = []
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				oauthProviderUrl: provider.baseUrl,
				signal,
				logs,
				fixture: {
					config: "apps/api/test/workerd/InboundFixture.stack.ts",
					stack: "InboundFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
				name: "Reading list helper",
				model: "gpt-4o-mini",
			})
			const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Reading list workspace",
			})
			const createdAutomations: Array<string> = []
			let createdAutomation: string | undefined
			let staleListReads = 0
			let selectedReads = 0
			const forward: typeof fetch = async (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				if (
					request.method === "GET" &&
					createdAutomation !== undefined &&
					pathname === `/v1/automations/${createdAutomation}` &&
					staleListReads > 0
				) {
					selectedReads++
					if (selectedReads === 1) {
						return Response.json(
							{ error: { type: "not_found", message: "Automation is not visible yet." } },
							{ status: 404 },
						)
					}
				}
				const response = await fetch(new Request(baseUrl + pathname + search, request))
				if (pathname !== "/v1/automations" || !response.ok) {
					return response
				}
				if (request.method === "POST") {
					const receipt = (await response.clone().json()) as { readonly id: string }
					createdAutomation = receipt.id
					createdAutomations.push(receipt.id)
				}
				if (request.method === "GET" && createdAutomation !== undefined && selectedReads < 2) {
					staleListReads++
					const page = (await response.json()) as {
						readonly data: ReadonlyArray<{ readonly id: string }>
						readonly next_page: string | null
					}
					return Response.json({
						...page,
						data: page.data.filter(({ id }) => id !== createdAutomation),
					})
				}
				return response
			}
			await withDashboard(
				forward,
				(origin) =>
					withChrome(chrome, async ({ evaluate, send }) => {
						const go = (path: string) => send("Page.navigate", { url: origin + path })
						const contains = (text: string) =>
							until(
								() =>
									evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(text)})`),
								text,
							)
						const click = (name: string, selector = "button") =>
							until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
										if (control.disabled || control.textContent.trim() !== ${JSON.stringify(name)}) return false;
										control.click();
										return true;
									})`),
								name,
							)
						const fill = async (selector: string, value: string) => {
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const input = document.querySelector(${JSON.stringify(selector)});
										if (!input || input.disabled) return false;
										input.focus();
										return true;
									})()`),
								selector,
							)
							await send("Input.insertText", { text: value })
						}
						const field = (label: string) =>
							`[...document.querySelectorAll("label")].find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control`

						await go("/integrations")
						await contains("Sign in")
						await fill('input[name="key"]', TEST_API_KEY)
						await click("Sign in")
						await contains("No incoming endpoints.")
						await click("Create an on-demand automation", "a")
						await contains("New on-demand automation")
						await fill("#automation-name", automationName)
						await fill("#automation-message", prompt)
						expect(
							await evaluate<boolean>('document.getElementById("automation-expression") === null'),
						).toBe(true)
						await click("Create and continue")
						const committedAutomation = await until(
							() => createdAutomation,
							"the committed Automation",
						)
						const automationId = await until(
							() =>
								evaluate<string | null>(
									'location.pathname === "/integrations" ? new URL(location.href).searchParams.get("automation") : null',
								),
							"return to endpoint setup with an automation ID",
						)
						expect(automationId).toBe(committedAutomation)
						expect(createdAutomations).toEqual([committedAutomation])
						const automation = await api.pollResourceReady<{
							readonly id: string
							readonly status: string
							readonly schedule: unknown
							readonly agent: { readonly id: string }
							readonly environment_id: string
						}>(`/v1/automations/${automationId}`, (resource) => resource.status === "active")
						expect(automation).toMatchObject({
							schedule: null,
							agent: { id: agent.id },
							environment_id: environment.id,
						})
						await until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll("#incoming-automation-id option")].some(option =>
									option.value === ${JSON.stringify(automation.id)} && option.textContent.trim() === ${JSON.stringify(automationName)}
								)`),
							"the saved automation in the endpoint form",
						)
						expect(
							await evaluate<string>('document.getElementById("incoming-automation-id").value'),
						).toBe(automation.id)
						expect(staleListReads).toBeGreaterThan(0)
						expect(selectedReads).toBeGreaterThanOrEqual(2)
						await click("Create endpoint")
						await contains("Signed webhook endpoint created")
						const endpoint = await until(
							() =>
								evaluate<string | undefined>(`[...document.querySelectorAll("input[readonly]")]
									.find(input => input.value.startsWith(${JSON.stringify(baseUrl + "/")}))?.value`),
							"the public endpoint URL",
						)
						const secret = await evaluate<string | undefined>(`${field("Signing secret")}?.value`)
						assert.ok(
							typeof secret === "string" && secret.startsWith("whsec_"),
							"A webhook creation must show its signing secret.",
						)
						await click("Done")
						await go("/integrations")
						await contains("Signed webhook")
						await until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll('section[aria-label="Incoming endpoints"] input[readonly]')]
									.some(input => input.value === ${JSON.stringify(endpoint)})`),
							"the saved endpoint after reload",
						)
						expect(await evaluate<boolean>(`Boolean(${field("Signing secret")})`)).toBe(false)

						const body = '{"event":"reading_list.updated"}\n'
						const deliver = (id: string) => {
							const timestamp = String(Math.floor(Date.now() / 1000))
							const key = Buffer.from(secret.slice("whsec_".length), "base64")
							const signature = createHmac("sha256", key)
								.update(`${id}.${timestamp}.${body}`)
								.digest("base64")
							return fetch(endpoint, {
								method: "POST",
								body,
								signal,
								headers: {
									"webhook-id": id,
									"webhook-timestamp": timestamp,
									"webhook-signature": `v1,${signature}`,
								},
							})
						}
						const accepted = await deliver("reading_list_1")
						expect(accepted.status, await accepted.clone().text()).toBe(200)
						const received = (await accepted.json()) as { readonly run_id: string }
						const receivedSession = await api.runSession(received.run_id, 60_000, signal)
						await api.waitForSession(
							receivedSession,
							(session) => session.status === "idle" && session.turn === 1,
							60_000,
							signal,
						)
						expect(provider.requests.map((request) => request.lastUserText)).toEqual([prompt])
						await click(automationName, 'section[aria-label="Incoming endpoints"] a')
						await contains(automationName)
						const recorded = await api.apiJson<{
							readonly run: number
							readonly automation_id: string
							readonly session_id: string
						}>(`/v1/automation_runs/${encodeURIComponent(received.run_id)}`)
						expect(recorded.status).toBe(200)
						expect(recorded.body).toMatchObject({
							automation_id: automation.id,
							session_id: receivedSession,
						})
						expect(recorded.body).toHaveProperty("incoming", { source: "webhook" })
						const runHref = `/automations/${automation.id}/runs/${recorded.body.run}`
						const sessionHref = `/sessions/${receivedSession}?from=${encodeURIComponent(runHref)}`
						const sessionLink = `table a[href="${sessionHref}"]`
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const link = document.querySelector(${JSON.stringify(sessionLink)});
									if (!link?.closest('tr')?.textContent.includes('Signed webhook')) return false;
									link.click();
									return true;
								})()`),
							"the signed webhook history row and its exact Session link",
						)
						await contains(reply)
						await click(`Run #${recorded.body.run}`, 'main [aria-label="Breadcrumb"] a')
						await until(
							() =>
								evaluate<boolean>(`location.pathname === ${JSON.stringify(runHref)} &&
									document.querySelector('[aria-label="Run details"]') !== null`),
							"the saved webhook run reached from its Session",
						)
						const trigger = await evaluate<string | null>(
							`[...document.querySelectorAll('dt')].find(term => term.textContent === 'Trigger')?.nextElementSibling?.textContent ?? null`,
						)
						expect(trigger).toBe("Signed webhook")

						await go("/integrations")
						await click("Revoke")
						await click("Revoke endpoint")
						await contains("No incoming endpoints.")
						expect((await deliver("reading_list_2")).status).toBe(404)
						await go("/integrations")
						await contains("No incoming endpoints.")
						const runs = await api.apiJson<{ readonly data: ReadonlyArray<unknown> }>(
							`/v1/automation_runs?automation_id=${automation.id}`,
						)
						expect(
							runs.status,
							`${JSON.stringify(runs.body)}\n${worker?.logs.slice(-75).join("") ?? ""}`,
						).toBe(200)
						expect(runs.body.data).toEqual([
							expect.objectContaining({ session_id: receivedSession }),
						])

						const organization = "ae69a7ad-9d20-459f-9d46-152f5376b8a3"
						const originalSecret = randomBytes(32).toString("base64url")
						const newSecret = randomBytes(32).toString("base64url")
						await go(`/integrations?source=linear&automation=${automation.id}`)
						await fill("#incoming-organization_id", organization)
						await click("Create endpoint")
						await contains("Linear endpoint created")
						const linearEndpoint = await until(
							() =>
								evaluate<string | undefined>(`(() => {
									const value = document.getElementById("created-endpoint-url")?.value;
									return value?.startsWith(${JSON.stringify(baseUrl + "/")}) ? value : undefined;
								})()`),
							"the Linear endpoint URL",
						)
						await click("Done")
						const event = (id: string) =>
							JSON.stringify({
								type: "Issue",
								action: "create",
								webhookTimestamp: Date.now(),
								organizationId: organization,
								data: { id },
							})
						const signedDelivery = (body: string, secret: string) =>
							fetch(linearEndpoint, {
								method: "POST",
								body,
								signal,
								headers: {
									"linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
								},
							})
						const acceptedSession = async (response: Response) => {
							expect(response.status, await response.clone().text()).toBe(200)
							const { run_id } = (await response.json()) as { readonly run_id: string }
							const session_id = await api.runSession(run_id, 60_000, signal)
							await api.waitForSession(
								session_id,
								(session) => session.status === "idle" && session.turn === 1,
								60_000,
								signal,
							)
							return { run_id, session_id }
						}
						const firstEvent = event("first-issue")
						expect((await signedDelivery(firstEvent, originalSecret)).status).toBe(401)
						await contains("Set signing secret")
						await fill('input[name="signing_secret"]', originalSecret)
						await click("Save secret")
						await contains("Replace signing secret")
						const firstSession = await acceptedSession(
							await signedDelivery(firstEvent, originalSecret),
						)
						await go("/integrations")
						await click("Replace signing secret", "summary")
						expect(
							await evaluate<string>(
								"document.querySelector('input[name=\"signing_secret\"]').value",
							),
						).toBe("")
						await fill('input[name="signing_secret"]', newSecret)
						await click("Save secret")
						await until(
							() =>
								evaluate<boolean>(
									'document.querySelector(\'input[name="signing_secret"]\')?.value === ""',
								),
							"the signing secret form clears after rotation",
						)
						const secondEvent = event("second-issue")
						expect((await signedDelivery(secondEvent, originalSecret)).status).toBe(401)
						const secondSession = await acceptedSession(
							await signedDelivery(secondEvent, newSecret),
						)
						expect(secondSession.session_id).not.toBe(firstSession.session_id)
						const replay = await signedDelivery(secondEvent, newSecret)
						expect(replay.status).toBe(200)
						expect(await replay.json()).toMatchObject({ run_id: secondSession.run_id })
						await click("Revoke")
						await click("Revoke endpoint")
						await contains("No incoming endpoints.")
						expect((await signedDelivery(event("third-issue"), newSecret)).status).toBe(404)
						expect(provider.requests.map((request) => request.lastUserText)).toEqual([
							prompt,
							prompt,
							prompt,
						])
						await go(`/integrations?source=stripe&automation=${automation.id}`)
						await click("Create endpoint")
						await contains("Stripe endpoint created")
						const simpleStripeEndpoint = await until(
							() =>
								evaluate<string | undefined>(`(() => {
									const value = document.getElementById("created-endpoint-url")?.value;
									return value?.startsWith(${JSON.stringify(baseUrl + "/")}) ? value : undefined;
								})()`),
							"the Stripe endpoint URL",
						)
						await click("Done")
						await contains("Stripe signing secret")
						const simpleStripeSecret = "whsec_" + randomBytes(32).toString("hex")
						await fill('input[name="signing_secret"]', simpleStripeSecret)
						await click("Save secret")
						await contains("Replace signing secret")
						const simpleCheckout = JSON.stringify({
							id: "evt_" + randomBytes(10).toString("hex"),
							type: "checkout.session.completed",
							data: { marker: "single-Agent checkout" },
						})
						const simpleTime = String(Math.floor(Date.now() / 1000))
						const simpleSignature = createHmac("sha256", simpleStripeSecret)
							.update(simpleTime + ".")
							.update(simpleCheckout)
							.digest("hex")
						const deliverCheckout = () =>
							fetch(simpleStripeEndpoint, {
								method: "POST",
								body: simpleCheckout,
								headers: { "stripe-signature": `t=${simpleTime},v1=${simpleSignature}` },
								signal,
							})
						const stripeSession = await acceptedSession(await deliverCheckout())
						const stripeReplay = await deliverCheckout()
						expect(stripeReplay.status).toBe(200)
						expect(await stripeReplay.json()).toMatchObject({ run_id: stripeSession.run_id })
						const history = await api.apiJson<{
							readonly data: ReadonlyArray<{ readonly session_id: string }>
						}>(`/v1/automation_runs?automation_id=${automation.id}`)
						expect(history.status).toBe(200)
						expect(history.body.data.map(({ session_id }) => session_id).sort()).toEqual(
							[
								receivedSession,
								firstSession.session_id,
								secondSession.session_id,
								stripeSession.session_id,
							].sort(),
						)
						expect(provider.requests.map((request) => request.lastUserText)).toEqual([
							prompt,
							prompt,
							prompt,
							prompt,
						])
						await click("Revoke")
						await click("Revoke endpoint")
						await contains("No incoming endpoints for this automation.")
						const created = await api.apiJson<{ readonly id: string }>("/v1/automations", {
							method: "POST",
							headers: { "idempotency-key": crypto.randomUUID() },
							body: {
								name: "Stripe checkout workflow",
								agent: agent.id,
								environment_id: environment.id,
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: "Record checkout" }] },
								],
								start: "done",
								nodes: {
									done: { type: "end", result: "{{trigger.event}} {{trigger.body.data.marker}}" },
								},
							},
						})
						expect(created.status).toBe(201)
						await go(`/integrations?source=stripe&automation=${created.body.id}`)
						await click("Create endpoint")
						await contains("Stripe endpoint created")
						const stripeEndpoint = await until(
							() =>
								evaluate<string | undefined>(`(() => {
									const value = document.getElementById("created-endpoint-url")?.value;
									return value?.startsWith(${JSON.stringify(baseUrl + "/")}) ? value : undefined;
								})()`),
							"the Stripe endpoint URL",
						)
						await click("Done")
						await contains("Stripe signing secret")
						const stripeSecret = "whsec_" + randomBytes(32).toString("hex")
						await fill('input[name="signing_secret"]', stripeSecret)
						await click("Save secret")
						await contains("Replace signing secret")
						const checkout = JSON.stringify({
							id: "evt_" + randomBytes(10).toString("hex"),
							type: "checkout.session.completed",
							data: { marker: "fixture checkout" },
						})
						const time = String(Math.floor(Date.now() / 1000))
						const signature = createHmac("sha256", stripeSecret)
							.update(time + ".")
							.update(checkout)
							.digest("hex")
						for (let attempt = 0; attempt < 2; attempt++) {
							const delivery = await fetch(stripeEndpoint, {
								method: "POST",
								body: checkout,
								headers: { "stripe-signature": `t=${time},v1=${signature}` },
								signal,
							})
							expect(delivery.status, await delivery.text()).toBe(200)
						}
						await expect
							.poll(() => api.apiJson(`/v1/automations/${created.body.id}/runs`), {
								timeout: 30_000,
							})
							.toMatchObject({
								status: 200,
								body: {
									data: [
										{
											status: "succeeded",
											result: "checkout.session.completed fixture checkout",
											incoming: { source: "stripe", event: "checkout.session.completed" },
										},
									],
								},
							})
						await go(`/automations/${created.body.id}`)
						await until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll('table tbody tr')].some(row =>
								row.textContent.includes('Stripe · checkout.session.completed'))`),
							"the native event type on the workflow history row",
						)
						const workflowRuns = await api.apiJson<{
							readonly data: ReadonlyArray<{ readonly id: string }>
						}>(`/v1/automations/${created.body.id}/runs`)
						const [workflowRun] = workflowRuns.body.data
						assert.ok(workflowRun)
						const workflowRunPath = `/v1/automation_runs/${workflowRun.id}`
						const original = await api.apiJson<{ readonly run: number }>(workflowRunPath)
						const incoming = { source: "stripe", event: "checkout.session.completed" }
						expect(original).toMatchObject({ status: 200, body: { incoming } })
						expect(
							await api.apiJson(`/v1/automations/${created.body.id}/runs/${original.body.run}`),
						).toMatchObject({ status: 200, body: { id: workflowRun.id, incoming } })
						const globalHistoryPath = `/v1/automation_runs?automation_id=${created.body.id}`
						await expect
							.poll(() => api.apiJson(globalHistoryPath), { timeout: 20_000 })
							.toMatchObject({
								status: 200,
								body: { data: [{ id: workflowRun.id, incoming }] },
							})
						const replayed = await api.apiJson<{ readonly id: string }>(
							workflowRunPath + "/rerun?start=done",
							{
								method: "POST",
								headers: { "idempotency-key": crypto.randomUUID() },
							},
						)
						expect(replayed.status).toBe(201)
						const replayRecord = () => api.apiJson(`/v1/automation_runs/${replayed.body.id}`)
						await expect.poll(replayRecord, { timeout: 20_000 }).toMatchObject({
							status: 200,
							body: {
								rerun_of: workflowRun.id,
								status: "succeeded",
								result: "checkout.session.completed fixture checkout",
							},
						})
						expect((await replayRecord()).body).not.toHaveProperty("incoming")
						expect(
							await api.apiJson(workflowRunPath + "/delivery", { method: "DELETE" }),
						).toMatchObject({
							status: 200,
							body: { deleted: true },
						})
						const erased = await api.apiJson(workflowRunPath)
						expect(erased).toMatchObject({ status: 200, body: { status: "succeeded" } })
						expect(erased.body).not.toHaveProperty("incoming")
						const globalHistory = await api.apiJson<{
							readonly data: ReadonlyArray<{ readonly id: string }>
						}>(globalHistoryPath)
						expect(globalHistory.status).toBe(200)
						const erasedInGlobalHistory = globalHistory.body.data.find(
							({ id }) => id === workflowRun.id,
						)
						expect(erasedInGlobalHistory).toMatchObject({ id: workflowRun.id })
						expect(erasedInGlobalHistory).not.toHaveProperty("incoming")

						const manual = await api.apiJson<{
							readonly id: string
							readonly session_id: string
						}>(`/v1/automations/${automation.id}/run`, {
							method: "POST",
							headers: { "idempotency-key": crypto.randomUUID() },
						})
						expect(manual.status).toBe(201)
						await api.waitForSession(
							manual.body.session_id,
							(session) => session.status === "idle" && session.turn === 1,
							60_000,
							signal,
						)
						const manualRecord = await api.apiJson(`/v1/automation_runs/${manual.body.id}`)
						expect(manualRecord).toMatchObject({
							status: 200,
							body: { session_id: manual.body.session_id, trigger: { type: "manual" } },
						})
						expect(manualRecord.body).not.toHaveProperty("incoming")
						const target = `/v1/automations/${created.body.id}`
						expect((await api.apiJson(target + "/pause", { method: "POST" })).status).toBe(200)
						await go("/integrations")
						await contains("Automation paused")
						expect((await api.apiJson(target + "/archive", { method: "POST" })).status).toBe(200)
						await go("/integrations")
						await contains("Inactive · Automation archived")
						await click("Revoke")
						await click("Revoke endpoint")
						await contains("No incoming endpoints.")
					}),
				TEST_API_KEY,
				baseUrl,
			)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await provider.close()
			}
		}
	},
)
