import okta from "@checkfu/integrations/services/okta"
import { once } from "node:events"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
import { setTimeout as delay } from "node:timers/promises"
import { expect, it } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"catches a late authoritative row after one authenticated registration wake",
	{ timeout: 360_000 },
	async ({ signal }) => {
		const origin = "https://fixture-tenant.okta.com"
		const host = new URL(origin).hostname
		const route = "/api/v1/eventHooks"
		const id = "vendor_hook_1"
		const upstreamToken = "fixture-management-authorization"
		const events = okta.reference.surfaces.events
		const event = events.types[0].type
		let callback = ""
		let key = ""
		let item: { published: string; uuid: string; eventType: string; value: string } | undefined
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		const calls: Array<string> = []
		const proxy = createServer((request, response) => {
			const json = (body: unknown, headers: Record<string, string> = {}) =>
				response
					.writeHead(200, { "content-type": "application/json", ...headers })
					.end(JSON.stringify(body))
			const run = async () => {
				const url = new URL(String(request.headers["x-fixture-provider-url"]))
				expect(url.origin).toBe(origin)
				expect(request.headers.authorization).toBe(`SSWS ${upstreamToken}`)
				if (request.method === "POST" && url.pathname === route) {
					calls.push("create")
					const { channel, events } = JSON.parse((await buffer(request)).toString("utf8")) as {
						readonly channel: {
							readonly config: {
								readonly uri: string
								readonly authScheme: { readonly value: string }
							}
						}
						readonly events: { readonly items: ReadonlyArray<string> }
					}
					callback = channel.config.uri
					key = channel.config.authScheme.value
					expect(key).toMatch(/^whsec_/u)
					expect(events.items).toEqual([event])
					expect(callback).toMatch(
						/^https:\/\/inbound-registration\.example\.com\/v1\/incoming\/inb_/u,
					)
					return json({
						id,
						status: "ACTIVE",
						verificationStatus: "UNVERIFIED",
						channel: { config: { uri: callback } },
						events,
					})
				}
				if (request.method === "POST" && url.pathname === `${route}/${id}/lifecycle/verify`) {
					calls.push("verify")
					const receiver = worker?.baseUrl + new URL(callback).pathname
					const probe = await fetch(receiver, {
						headers: { "x-okta-verification-challenge": "fixture-nonce", authorization: key },
						signal,
					})
					expect(probe.status).toBe(200)
					expect(await probe.json()).toEqual({ verification: "fixture-nonce" })
					return json({
						id,
						status: "ACTIVE",
						verificationStatus: "VERIFIED",
						channel: { config: { uri: callback } },
					})
				}
				if (request.method === "GET" && url.pathname === "/api/v1/logs") {
					const after = url.searchParams.get("after")
					calls.push(`log:${after ?? "initial"}`)
					expect(url.searchParams.get("filter")).toBe(`eventType eq "${event}"`)
					expect(url.searchParams.get("limit")).toBe("10")
					expect(url.searchParams.get("sortOrder")).toBe("ASCENDING")
					expect(url.searchParams.get("until")).toBeNull()
					expect(url.searchParams.get("since") !== null).toBe(after === null)
					const rows = after === "idle" && item !== undefined ? [item] : []
					const checkpoint = rows.length > 0 || after === "event-1" ? "event-1" : "idle"
					return json(rows, {
						link: `<${origin}/api/v1/logs?after=${checkpoint}&filter=ignore>; rel="next"`,
					})
				}
				if (request.method === "POST" && url.pathname === `${route}/${id}/lifecycle/deactivate`) {
					calls.push("deactivate")
					return json({ id, status: "INACTIVE" })
				}
				if (request.method === "DELETE" && url.pathname === `${route}/${id}`) {
					calls.push("delete")
					response.writeHead(204).end()
					return
				}
				response.writeHead(404).end()
			}
			void run().catch((error: unknown) => {
				response.writeHead(502).end(String(error))
			})
		})
		try {
			proxy.listen(0, "127.0.0.1")
			await once(proxy, "listening")
			const address = proxy.address()
			if (address === null || typeof address === "string") {
				throw new Error("Missing fixture address")
			}
			worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: origin,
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
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Event feed listener", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Event feed fixture" }),
				api.createResource("/v1/vaults", { display_name: "Notification credentials" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Scoped management token",
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [origin + route, origin + "/api/v1/logs"] },
					send: { type: "header", name: "Authorization", value: "SSWS {token}" },
					token: upstreamToken,
				},
			})
			const automation = await api.createResource("/v1/automations", {
				name: "Record authoritative log events",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Record the event." }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "Recorded." } },
			})
			await api.pollResourceReady(`/v1/automations/${automation.id}`)
			const binding = await api.createResource<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				{
					type: "webhook",
					catalog_source: okta.id,
					event,
					automation_id: automation.id,
				},
			)
			const path = `/v1/inbound_bindings/${binding.id}`
			const registration = await api.apiJson(path + "/subscription", {
				method: "POST",
				body: {
					credential: { vault_id: vault.id, credential_id: credential.id },
					events: [event],
					inputs: { name: "Fixture events" },
					settings: { host },
				},
				signal,
			})
			expect(registration).toMatchObject({
				status: 200,
				body: { subscription: "registered", needs_signing_secret: false },
			})
			expect(JSON.stringify(registration.body)).not.toContain(key)
			expect(calls).toEqual(["create", "verify"])
			const history = async () =>
				(
					await api.apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						`/v1/automations/${automation.id}/runs`,
					)
				).body.data
			const notify = (token: string, body: string) =>
				fetch(baseUrl + binding.path, {
					method: "POST",
					body,
					headers: { [events.verify.header]: token, "content-type": "application/json" },
					signal,
				})
			const unsigned = JSON.stringify({
				data: { events: [{ uuid: "made-up", eventType: event, value: "claimed" }] },
			})
			expect((await notify("wrong", unsigned)).status).toBe(401)
			expect((await notify(`${key}, ${key}`, unsigned)).status).toBe(401)
			expect(calls).toEqual(["create", "verify"])
			const published = new Date().toISOString()
			expect((await notify(key, unsigned)).status).toBe(204)
			await expect.poll(() => calls.at(-1), { timeout: 30_000 }).toBe("log:initial")
			expect(await history()).toEqual([])
			item = {
				published,
				uuid: "owned-row-uuid",
				eventType: event,
				value: "vendor row",
			}
			// The provider delivers the notification before making the row visible.
			// The first empty read must preserve its cursor and schedule its own retry.
			await expect.poll(history, { timeout: 45_000 }).toHaveLength(1)
			expect(calls.slice(2, 4)).toEqual(["log:initial", "log:idle"])
			const [run] = await history()
			if (run === undefined) {
				throw new Error("The delayed authoritative row did not create a run.")
			}
			expect(await api.apiJson(`/v1/automation_runs/${run.id}/delivery`)).toMatchObject({
				status: 200,
				body: { body: { uuid: "owned-row-uuid", value: "vendor row" } },
			})
			expect((await notify(key, unsigned)).status).toBe(204)
			await expect.poll(() => calls.at(-1), { timeout: 30_000 }).toBe("log:event-1")
			expect(calls.at(-1)).toBe("log:event-1")
			expect((await history()).map(({ id }) => id)).toEqual([run.id])
			expect(await api.apiJson(path, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(calls.slice(-2)).toEqual(["deactivate", "delete"])
			expect((await notify(key, unsigned)).status).toBe(404)
			const afterRevocation = [...calls]
			await delay(32_000, undefined, { signal })
			expect(calls).toEqual(afterRevocation)
		} finally {
			proxy.closeAllConnections()
			await Promise.all([
				worker?.stop(),
				new Promise<void>((settle) => {
					proxy.close(() => settle())
				}),
			])
		}
	},
)
