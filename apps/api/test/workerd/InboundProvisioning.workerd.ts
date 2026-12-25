import ashby from "@checkfu/integrations/services/ashby"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
import { expect, it } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"answers a signed provisioning probe during a real Vault call and admits deliveries after the receipt",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const origin = ashby.reference.surfaces.api.base_url
		const token = "fixture-provisioning-vault-key"
		const expectedAuth = "Basic " + Buffer.from(token + ":").toString("base64")
		const protocol = ashby.reference.surfaces.events
		const sample = protocol.examples[0]
		const event = sample.expected.event
		const vendorId = protocol.subscribe.response_example.body.results.id
		const ping = JSON.stringify({ action: "ping", data: {} })
		const calls: Array<string> = []
		const upstreamErrors: Array<unknown> = []
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		let signingKey: string | undefined
		const signed = (path: string, body: string, secret: string) =>
			fetch(new URL(path, worker?.baseUrl), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[protocol.verify.header]:
						"sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
				},
				body,
				signal,
			})
		const proxy = createServer((request, response) => {
			const answer = async () => {
				const url = URL.parse(String(request.headers["x-fixture-provider-url"]))
				if (url?.origin !== origin || request.headers.authorization !== expectedAuth) {
					response.writeHead(403).end()
					return
				}
				const requestBody = JSON.parse((await buffer(request)).toString("utf8")) as Record<
					string,
					string
				>
				calls.push(`${request.method} ${url.pathname}`)
				response.setHeader("content-type", "application/json")
				if (`${request.method} ${url.pathname}` === protocol.subscribe.request) {
					const callbackUrl = requestBody["requestUrl"]
					const key = requestBody["secretToken"]
					if (callbackUrl === undefined || key === undefined) {
						throw new Error("Registration must supply a callback URL and signing key.")
					}
					const callback = new URL(callbackUrl)
					expect(callback.origin).toBe("https://inbound-registration.example.com")
					signingKey = key
					expect(key).toMatch(/^whsec_/u)
					const denied = await signed(callback.pathname, ping, "different-fixture-signing-key")
					expect(denied.status).toBe(401)
					const beforeReceipt = await signed(callback.pathname, sample.body, key)
					expect(beforeReceipt.status).toBe(503)
					const acknowledged = await signed(callback.pathname, ping, key)
					expect(acknowledged.status).toBe(200)
					expect(await acknowledged.text()).toBe("")
					response.end(
						JSON.stringify({
							success: true,
							results: {
								id: vendorId,
								enabled: true,
								requestUrl: callback.href,
								webhookType: requestBody["webhookType"],
							},
						}),
					)
					return
				}
				expect(`${request.method} ${url.pathname}`).toBe(protocol.subscribe.unsubscribe)
				expect(requestBody).toEqual({ webhookId: vendorId })
				response.end(JSON.stringify({ success: true, results: { webhookId: vendorId } }))
			}
			void answer().catch((error: unknown) => {
				upstreamErrors.push(error)
				response.writeHead(502).end()
			})
		})
		try {
			proxy.listen(0, "127.0.0.1")
			await once(proxy, "listening")
			const address = proxy.address()
			if (address === null || typeof address === "string") {
				throw new Error("Missing provisioning fixture port.")
			}
			worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: origin,
				fixture: {
					config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
					stack: "InboundRegistrationFixture",
					worker: "ApiWorker",
					harness: true,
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
				api.createResource("/v1/agents", { name: "Provisioning fixture", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Provisioning fixture" }),
				api.createResource("/v1/vaults", { display_name: "Provisioning fixture" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Provisioning credential",
				auth: {
					type: "static_secret",
					token,
					scope: { match: "prefix", targets: [origin + "/"] },
					send: { type: "basic", username: "{token}", password: "" },
				},
			})
			const automation = await api.createResource("/v1/automations", {
				name: "Record delivery",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Record the event." }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "Recorded." } },
			})
			await api.pollResourceReady(`/v1/automations/${automation.id}`)
			const binding = await api.createResource<{ path: string; id: string }>(
				"/v1/inbound_bindings",
				{
					type: "webhook",
					catalog_source: ashby.id,
					event,
					automation_id: automation.id,
				},
			)
			const endpoint = `/v1/inbound_bindings/${binding.id}`
			const registered = await api.apiJson(endpoint + "/subscription", {
				method: "POST",
				body: { credential: { vault_id: vault.id, credential_id: credential.id }, events: [event] },
				signal,
			})
			expect(upstreamErrors).toEqual([])
			expect(registered).toMatchObject({ status: 200, body: { subscription: "registered" } })
			if (signingKey === undefined) {
				throw new Error("No signing key reached the scripted upstream.")
			}
			expect(JSON.stringify(registered)).not.toContain(signingKey)
			const first = await signed(binding.path, sample.body, signingKey)
			const replay = await signed(binding.path, sample.body, signingKey)
			expect(first.status).toBe(200)
			expect(replay.status).toBe(200)
			const delivered = (await first.json()) as { readonly run_id?: string }
			expect(delivered.run_id).toMatch(/^arun_/u)
			expect(await replay.json()).toMatchObject({ run_id: delivered.run_id })
			expect(await api.apiJson(endpoint, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect((await signed(binding.path, ping, signingKey)).status).toBe(404)
			expect(calls).toEqual([protocol.subscribe.request, protocol.subscribe.unsubscribe])
		} finally {
			await worker?.stop()
			await new Promise<void>((resolve) => {
				proxy.close(() => resolve())
			})
		}
	},
)
