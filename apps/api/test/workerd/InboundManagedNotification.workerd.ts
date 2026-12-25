import { createHmac } from "node:crypto"
import { once } from "node:events"
import type { ServerResponse } from "node:http"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
import { expect, it } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"resumes a managed notification drain from its durable cursor after Worker loss",
	{ timeout: 900_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const origin = "https://api.airtable.com"
		const baseId = "app00000000000000"
		const webhookId = "ach00000000000000"
		const collection = `/v0/bases/${baseId}/webhooks`
		const token = "fixture-managed-notification-token"
		const secret = Buffer.from("fixture-managed-notification-signer").toString("base64")
		const calls: Array<string> = []
		type Payload = { timestamp: string; baseTransactionNumber: number; value: string }
		type VendorResponse =
			| { id: string; macSecretBase64: string; expirationTime: string }
			| { cursor: number; mightHaveMore: boolean; payloads: ReadonlyArray<Payload> }
		const payloads: Array<Payload> = []
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		let blocked: ServerResponse | undefined
		let holdNext = false
		const proxy = createServer((request, reply) => {
			const respond = (status: number, data?: VendorResponse) => {
				if (data === undefined) {
					reply.writeHead(status).end()
					return
				}
				reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data))
			}
			const forward = async () => {
				const upstream = URL.parse(String(request.headers["x-fixture-provider-url"]))
				if (upstream?.origin !== origin || request.headers.authorization !== `Bearer ${token}`) {
					respond(401)
					return
				}
				if (request.method === "POST" && upstream.pathname === collection) {
					const body = JSON.parse((await buffer(request)).toString("utf8")) as {
						readonly notificationUrl: string
					}
					expect(body.notificationUrl).toMatch(
						/^https:\/\/inbound-registration\.example\.com\/v1\/incoming\/inb_/u,
					)
					calls.push("register")
					respond(201, {
						id: webhookId,
						macSecretBase64: secret,
						expirationTime: new Date(Date.now() + 3_600_000).toISOString(),
					})
					return
				}
				if (request.method === "DELETE" && upstream.pathname === `${collection}/${webhookId}`) {
					calls.push("remove")
					respond(204)
					return
				}
				if (
					request.method !== "GET" ||
					upstream.pathname !== `${collection}/${webhookId}/payloads`
				) {
					respond(404)
					return
				}
				const cursor = Number(upstream.searchParams.get("cursor"))
				if (!Number.isSafeInteger(cursor) || cursor < 1 || cursor > payloads.length + 1) {
					respond(400)
					return
				}
				expect(upstream.searchParams.get("limit")).toBe("10")
				calls.push(`read:${cursor}`)
				if (holdNext) {
					holdNext = false
					blocked = reply
					return
				}
				const page = payloads.slice(cursor - 1, cursor + 1)
				const next = cursor + page.length
				respond(200, { cursor: next, mightHaveMore: next <= payloads.length, payloads: page })
			}
			void forward().catch(() => respond(502))
		})
		try {
			proxy.listen(0, "127.0.0.1")
			await once(proxy, "listening")
			const address = proxy.address()
			if (address === null || typeof address === "string") {
				throw new Error("Missing managed notification fixture port.")
			}
			const start = (stage?: string) =>
				startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
					oauthProviderUrl: `http://127.0.0.1:${address.port}`,
					oauthProviderOrigin: origin,
					waitForApply: true,
					fixture: {
						config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
						stack: "InboundRegistrationFixture",
						worker: "ApiWorker",
						harness: true,
					},
					signal,
				})
			worker = await start()
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Change listener", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Notification fixture" }),
				api.createResource("/v1/vaults", { display_name: "Notification credentials" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Owned webhook token",
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [origin + collection] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const automation = await api.createResource("/v1/automations", {
				name: "Record change payloads",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Record one change." }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "Recorded." } },
			})
			await api.pollResourceReady(`/v1/automations/${automation.id}`)
			const binding = await api.createResource<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				{
					type: "webhook",
					automation_id: automation.id,
					catalog_source: "airtable",
					event: "changes",
				},
			)
			const path = `/v1/inbound_bindings/${binding.id}`
			expect(
				await api.apiJson(`${path}/subscription`, {
					method: "POST",
					body: {
						credential: { vault_id: vault.id, credential_id: credential.id },
						events: ["changes"],
						inputs: { baseId },
					},
				}),
			).toMatchObject({ status: 200, body: { subscription: "registered" } })
			const notify = async (id = baseId) => {
				const body = JSON.stringify({
					base: { id },
					webhook: { id: webhookId },
					timestamp: new Date().toISOString(),
				})
				const mac = createHmac("sha256", Buffer.from(secret, "base64")).update(body).digest("hex")
				const reply = await fetch(new URL(binding.path, worker?.baseUrl), {
					method: "POST",
					body,
					headers: {
						"content-type": "application/json",
						"x-airtable-content-mac": `hmac-sha256=${mac}`,
					},
					signal,
				})
				return { status: reply.status, body: await reply.text() }
			}
			const history = async () =>
				(
					await api.apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						`/v1/automations/${automation.id}/runs`,
					)
				).body.data
			expect(await notify("app11111111111111")).toMatchObject({ status: 401 })
			expect(calls).toEqual(["register"])
			payloads.push(
				{ timestamp: new Date().toISOString(), baseTransactionNumber: 7, value: "first" },
				{ timestamp: new Date().toISOString(), baseTransactionNumber: 7, value: "second" },
			)
			expect(await notify()).toEqual({ status: 204, body: "" })
			await expect.poll(history, { timeout: 45_000 }).toHaveLength(2)
			const initial = (await history()).map(({ id }) => id)
			expect(await notify()).toEqual({ status: 204, body: "" })
			await expect.poll(() => calls.at(-1), { timeout: 30_000 }).toBe("read:3")
			payloads.push({
				timestamp: new Date().toISOString(),
				baseTransactionNumber: 8,
				value: "third",
			})
			holdNext = true
			expect(await notify()).toEqual({ status: 204, body: "" })
			await expect.poll(() => blocked !== undefined, { timeout: 30_000 }).toBe(true)
			const callsBeforeRestart = calls.length
			const { stage } = worker
			await worker.crash()
			blocked?.destroy()
			worker = await start(stage)
			await expect.poll(history, { timeout: 60_000 }).toHaveLength(3)
			expect(calls.slice(callsBeforeRestart)).toEqual(["read:3"])
			const recovered = (await history()).map(({ id }) => id)
			expect(recovered).toEqual(expect.arrayContaining(initial))
			const added = recovered.find((id) => !initial.includes(id))
			if (added === undefined) {
				throw new Error("The recovered drain did not create a new Automation run.")
			}
			expect(await api.apiJson(`/v1/automation_runs/${added}/delivery`)).toMatchObject({
				status: 200,
				body: { body: { value: "third" } },
			})
			expect(await notify()).toEqual({ status: 204, body: "" })
			await expect.poll(() => calls.at(-1), { timeout: 30_000 }).toBe("read:4")
			expect((await history()).map(({ id }) => id)).toEqual(recovered)
			expect(await api.apiJson(path, { method: "DELETE" })).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(await notify()).toMatchObject({ status: 404 })
			expect(calls.at(-1)).toBe("remove")
		} finally {
			blocked?.destroy()
			proxy.closeAllConnections()
			await Promise.all([
				worker?.stop(),
				new Promise<void>((resolve) => {
					proxy.close(() => resolve())
				}),
			])
		}
	},
)
