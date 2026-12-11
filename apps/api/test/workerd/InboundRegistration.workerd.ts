import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
import { serve } from "@emulators/core"
import { expect, it } from "vitest"
import { startGitHubEmulator } from "./GitHubEmulator.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"registers, delivers and removes a GitHub repository hook through the workspace Vault",
	{
		timeout: 300_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		const github = await startGitHubEmulator()
		const calls: Array<{
			readonly url: string
			readonly method: string
			readonly callback?: string
		}> = []
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		const proxy = createServer((request, response) => {
			const forward = async () => {
				const upstream = new URL(String(request.headers["x-fixture-provider-url"]))
				const method = request.method ?? "GET"
				const headers = {
					authorization: String(request.headers.authorization),
					"content-type": "application/json",
				}
				let body: string | undefined
				let translatedCallback:
					| { readonly publicUrl: string; readonly localUrl: string }
					| undefined
				if (method === "POST") {
					const chunks: Array<Uint8Array> = []
					for await (const chunk of request) {
						chunks.push(Buffer.from(chunk))
					}
					const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
						readonly config: { url: string; readonly secret: string }
					}
					const callback = new URL(payload.config.url)
					expect(callback.origin).toBe("https://inbound-registration.example.com")
					expect(payload.config.secret).toMatch(/^whsec_/u)
					calls.push({ method, url: upstream.href, callback: callback.href })
					translatedCallback = {
						publicUrl: callback.href,
						localUrl: worker?.baseUrl + callback.pathname,
					}
					payload.config.url = translatedCallback.localUrl
					body = JSON.stringify(payload)
				} else {
					calls.push({ method, url: upstream.href })
				}
				const reply = await fetch(new URL(upstream.pathname, github.baseUrl), {
					method,
					headers,
					...(body === undefined ? {} : { body }),
					redirect: "manual",
				})
				const contentType = reply.headers.get("content-type")
				response.writeHead(
					reply.status,
					contentType === null ? {} : { "content-type": contentType },
				)
				const replyBody = await reply.text()
				if (reply.ok && translatedCallback !== undefined) {
					const receipt = JSON.parse(replyBody) as { config: { url: string } }
					expect(receipt.config.url).toBe(translatedCallback.localUrl)
					receipt.config.url = translatedCallback.publicUrl
					response.end(JSON.stringify(receipt))
					return
				}
				response.end(replyBody)
			}
			void forward().catch((error: unknown) => {
				response.writeHead(502).end(error instanceof Error ? error.message : String(error))
			})
		})
		try {
			proxy.listen(0, "127.0.0.1")
			await once(proxy, "listening")
			const address = proxy.address()
			if (address === null || typeof address === "string") {
				throw new Error("Missing repository registration fixture port.")
			}
			worker = await startAlchemyDev(github.baseUrl, github.baseUrl, undefined, {
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: "https://api.github.com",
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
			const agent = await api.createResource("/v1/agents", {
				name: "Repository listener",
				model: "gpt-4o-mini",
			})
			const environment = await api.createResource("/v1/environments", {
				name: "Repository fixture",
			})
			const automation = await api.createResource("/v1/automations", {
				name: "Record issue changes",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Record the issue." }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "Recorded." } },
			})
			await api.pollResourceReady(`/v1/automations/${automation.id}`)
			const vault = await api.createResource("/v1/vaults", { display_name: "Repository webhooks" })
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Repository hook token",
				auth: {
					type: "static_secret",
					scope: {
						match: "prefix",
						targets: ["https://api.github.com/repos/checkfu-fixture/event-routing/hooks"],
					},
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: github.token,
				},
			})
			const repository = await github.repository()
			const binding = await api.createResource<{
				readonly id: string
				readonly path: string
				readonly signing_secret: string
			}>("/v1/inbound_bindings", {
				type: "github",
				event: "issues.opened",
				repository_id: String(repository.id),
				automation_id: automation.id,
			})
			const path = `/v1/inbound_bindings/${binding.id}`
			const body = {
				credential: { vault_id: vault.id, credential_id: credential.id },
				events: ["issues"],
				inputs: { owner: "checkfu-fixture", repo: "event-routing" },
			}
			expect(
				await api.apiJson(path + "/subscription", {
					method: "POST",
					body: { ...body, events: ["pull_request"] },
				}),
			).toMatchObject({ status: 400 })
			expect(calls).toEqual([])
			const register = () => api.apiJson(path + "/subscription", { method: "POST", body })
			expect(await register()).toMatchObject({
				status: 200,
				body: { subscription: "registered" },
			})
			expect(await register()).toMatchObject({ status: 200, body: { subscription: "registered" } })
			expect(calls).toEqual([
				{
					method: "POST",
					url: "https://api.github.com/repos/checkfu-fixture/event-routing/hooks",
					callback: "https://inbound-registration.example.com" + binding.path,
				},
			])
			const [hook] = await github.hooks()
			if (hook === undefined) {
				throw new Error("The GitHub emulator did not create the webhook.")
			}
			await github.openIssue("Scheduled launch")
			await expect
				.poll(() => github.deliveries(hook.id).find(({ event }) => event === "issues"), {
					timeout: 20_000,
				})
				.toMatchObject({ status_code: 200 })
			expect(await api.apiJson(path, { method: "DELETE" })).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(await github.hooks()).toEqual([])
			expect(calls.map(({ method }) => method)).toEqual(["POST", "DELETE"])
			await github.openIssue("After revocation")
			expect(github.deliveries(hook.id).filter(({ event }) => event === "issues")).toHaveLength(1)
		} finally {
			proxy.closeAllConnections()
			await Promise.all([
				worker?.stop(),
				github.close(),
				new Promise<void>((done) => {
					proxy.close(() => done())
				}),
			])
		}
	},
)

it(
	"owns the Typeform callback tag through native Vault registration and removal",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const vendorApi = "https://api.typeform.com/forms/fixture-form/webhooks/"
		const publicApi = "https://inbound-registration.example.com"
		const token = "tfp_fixture_registration_token"
		const calls: Array<{ method: string; url: string }> = []
		let installed:
			| {
					readonly url: string
					readonly secret: string
					readonly event_types: Readonly<Record<string, boolean>>
			  }
			| undefined
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		const proxy = createServer((request, response) => {
			const run = async () => {
				const url = String(request.headers["x-fixture-provider-url"])
				const method = request.method ?? "GET"
				calls.push({ method, url })
				if (!url.startsWith(vendorApi) || request.headers.authorization !== `Bearer ${token}`) {
					response.writeHead(401).end()
					return
				}
				if (method === "PUT") {
					installed = JSON.parse((await buffer(request)).toString("utf8")) as typeof installed
					const tag = new URL(url).pathname.split("/").at(-1)
					response.writeHead(200, { "content-type": "application/json" })
					response.end(
						JSON.stringify({
							id: "vendor-receipt",
							tag,
							enabled: true,
							verify_ssl: true,
							url: installed?.url,
							event_types: installed?.event_types,
						}),
					)
					return
				}
				response.writeHead(method === "DELETE" ? 204 : 405).end()
			}
			void run().catch(() => response.writeHead(502).end())
		})
		try {
			proxy.listen(0, "127.0.0.1")
			await once(proxy, "listening")
			const address = proxy.address()
			if (address === null || typeof address === "string") {
				throw new Error("Missing Typeform registration fixture port.")
			}
			worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: "https://api.typeform.com",
				fixture: {
					config: "apps/api/test/workerd/CatalogConnectionFixture.stack.ts",
					stack: "CatalogConnectionFixture",
					worker: "ApiWorker",
				},
				signal,
			})
			const { baseUrl } = worker
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Form listener", model: "gpt-4o-mini" }),
				api.createResource("/v1/environments", { name: "Form fixture" }),
				api.createResource("/v1/vaults", { display_name: "Form webhooks" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Form webhook token",
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [vendorApi] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const automation = await api.createResource("/v1/automations", {
				name: "Record form responses",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Record the form response." }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "Recorded." } },
			})
			await api.pollResourceReady(`/v1/automations/${automation.id}`)
			const binding = await api.createResource<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				{
					type: "webhook",
					catalog_source: "typeform",
					automation_id: automation.id,
					event: "form_response",
					source_account: "fixture-form",
				},
			)
			const endpoint = `/v1/inbound_bindings/${binding.id}`
			const body = {
				credential: { vault_id: vault.id, credential_id: credential.id },
				events: ["form_response"],
				inputs: { form_id: "fixture-form" },
			}
			expect(
				await api.apiJson(endpoint + "/subscription", {
					method: "POST",
					body: { ...body, inputs: { ...body.inputs, tag: "another-hook" } },
					signal,
				}),
			).toMatchObject({ status: 400 })
			expect(calls).toEqual([])
			const register = () =>
				api.apiJson(endpoint + "/subscription", { method: "POST", body, signal })
			const registration = await register()
			expect(registration).toMatchObject({
				status: 200,
				body: { subscription: "registered", needs_signing_secret: false },
			})
			expect(await register()).toEqual(registration)
			expect(installed?.url).toBe(publicApi + binding.path)
			expect(installed?.secret).toMatch(/^whsec_/u)
			const secret = installed?.secret
			if (secret === undefined) {
				throw new Error("The Typeform emulator received no signing secret.")
			}
			expect(JSON.stringify(registration.body)).not.toContain(secret)
			const signed = (form_id: string) => {
				const payload = JSON.stringify({
					event_id: "native-form-event",
					event_type: "form_response",
					form_response: { form_id },
				})
				return fetch(baseUrl + binding.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"typeform-signature":
							"sha256=" + createHmac("sha256", secret).update(payload).digest("base64"),
					},
					body: payload,
					signal,
				})
			}
			expect(await (await signed("other-form")).json()).toEqual({ status: "ignored" })
			const delivery = await signed("fixture-form")
			expect(delivery.status).toBe(200)
			const receipt = (await delivery.json()) as { readonly run_id?: string }
			expect(receipt.run_id).toMatch(/^arun_/u)
			expect(await (await signed("fixture-form")).json()).toEqual(receipt)
			expect(await api.apiJson(endpoint, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(calls).toEqual([
				{ method: "PUT", url: vendorApi + binding.id },
				{ method: "DELETE", url: vendorApi + binding.id },
			])
			expect((await signed("fixture-form")).status).toBe(404)
		} finally {
			proxy.closeAllConnections()
			await Promise.all([
				worker?.stop(),
				new Promise<void>((done) => {
					proxy.close(() => done())
				}),
			])
		}
	},
)

const nowPlus = (milliseconds: number) => new Date(Date.now() + milliseconds).toISOString()

it(
	"keeps managed subscription renewal and cleanup durable through the workspace Vault",
	{ timeout: 900_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const origin = "https://api.airtable.com"
		const baseId = "app00000000000000"
		const subscriptionId = "ach00000000000000"
		const token = "fixture-managed-lifecycle-token"
		const secret = Buffer.from("fixture-managed-webhook-signing-key").toString("base64")
		const collection = `/v0/bases/${baseId}/webhooks`
		const resource = `${collection}/${subscriptionId}`
		const calls: Array<{ method: string; path: string; body: unknown }> = []
		const leases = new Map<string, string>()
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const target = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (
					target?.origin !== origin ||
					request.headers.get("authorization") !== `Bearer ${token}`
				) {
					return new Response(null, { status: 401 })
				}
				const text = await request.text()
				const body: unknown = text === "" ? null : JSON.parse(text)
				const path = target.pathname
				const method = request.method
				calls.push({ method, path, body })
				if (method === "POST" && path === collection && !leases.has(resource)) {
					const expiry = nowPlus(12_000)
					leases.set(resource, expiry)
					return Response.json(
						{ id: subscriptionId, macSecretBase64: secret, expirationTime: expiry },
						{ status: 201 },
					)
				}
				if (method === "POST" && path === resource + "/refresh" && leases.has(resource)) {
					const earlier = leases.get(resource)
					const receiptLost = calls.filter((request) => request.path === path).length === 2
					const expiry = nowPlus(receiptLost ? 120_000 : 20_000)
					expect(expiry > (earlier ?? "")).toBe(true)
					leases.set(resource, expiry)
					return receiptLost
						? new Response(null, { status: 503 })
						: Response.json({ expirationTime: expiry })
				}
				if (method === "DELETE" && path === resource && leases.delete(resource)) {
					return new Response(null, { status: 204 })
				}
				return new Response(null, { status: 404 })
			},
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			if (!gateway.listening) {
				await once(gateway, "listening")
			}
			const address = gateway.address()
			if (address === null || typeof address === "string") {
				throw new Error("The subscription fixture did not bind a port.")
			}
			const upstream = `http://127.0.0.1:${address.port}`
			const start = (stage?: string) =>
				startAlchemyDev(upstream, upstream, stage, {
					waitForApply: true,
					fixture: {
						config: "apps/api/test/workerd/CatalogConnectionFixture.stack.ts",
						stack: "CatalogConnectionFixture",
						worker: "ApiWorker",
					},
					oauthProviderOrigin: origin,
					oauthProviderUrl: upstream,
					signal,
				})
			worker = await start()
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const vault = await api.createResource("/v1/vaults", {
				display_name: "Subscription accounts",
			})
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [origin + collection] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const automation = await api.createResource("/v1/automations", {
				name: "Record subscription changes",
				start: "done",
				nodes: { done: { type: "end" } },
			})
			const binding = await api.createResource<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				{
					type: "webhook",
					catalog_source: "airtable",
					automation_id: automation.id,
					event: "changes",
				},
			)
			const endpoint = `/v1/inbound_bindings/${binding.id}`
			const register = () =>
				api.apiJson(endpoint + "/subscription", {
					method: "POST",
					body: {
						credential: { vault_id: vault.id, credential_id: credential.id },
						events: ["changes"],
						inputs: { baseId },
					},
					signal,
				})
			const read = () => api.apiJson(endpoint, { signal })
			const revoke = () => api.apiJson(endpoint, { method: "DELETE", signal })
			const registered = await register()
			expect(registered).toMatchObject({
				status: 200,
				body: { subscription: "registered", needs_signing_secret: false },
			})
			expect(JSON.stringify(registered.body)).not.toContain(secret)
			expect(await register()).toEqual(registered)
			const create = {
				method: "POST",
				path: collection,
				body: {
					notificationUrl: `https://inbound-registration.example.com${binding.path}`,
					specification: { options: { filters: { dataTypes: ["tableData"] } } },
				},
			}
			const renew = { method: "POST", path: resource + "/refresh", body: null }
			await expect.poll(() => calls, { timeout: 25_000 }).toEqual([create, renew])
			expect(await read()).toMatchObject({ status: 200, body: { subscription: "registered" } })
			await expect
				.poll(read, { timeout: 30_000 })
				.toMatchObject({ status: 200, body: { subscription: "uncertain" } })
			expect(calls).toEqual([create, renew, renew])
			expect(leases.size).toBe(1)

			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			expect(await read()).toMatchObject({ status: 200, body: { subscription: "uncertain" } })
			expect(await revoke()).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(await revoke()).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(await read()).toMatchObject({ status: 404 })
			expect(calls).toEqual([
				create,
				renew,
				renew,
				{ method: "DELETE", path: resource, body: null },
			])
			expect(leases.size).toBe(0)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await new Promise<void>((resolve) => {
					gateway.close(() => resolve())
					gateway.closeAllConnections()
				})
			}
		}
	},
)

it(
	"discovers and delivers signed MCP events through the workspace Vault",
	{ timeout: 300_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const origin = "https://mcp.example.com"
		const serverUrl = origin + "/mcp"
		const token = "fixture-mcp-event-discovery-token"
		const validatedDefinition = {
			name: "Fixture MCP Events",
			reference: {
				domain: "mcp.example.com",
				surfaces: {
					mcp: {
						url: serverUrl,
						transport: "streamable_http",
						auth: "key",
						events: {
							delivery: "webhook",
							capability_advertisement: true,
							signing: "standard_webhooks",
							challenge: "signed_body",
							subscription_header: "x-mcp-subscription-id",
							replay: "unsupported",
							lease: { renewable: true, default_ttl_seconds: 3600 },
							reconciliation: {
								matching_tuple_resubscribe: true,
								source: "https://mcp.example.com/docs/events#idempotency",
							},
							arguments: {
								max_bytes: 4096,
								max_depth: 4,
								max_nodes: 32,
								editor_hints: [
									{
										event: "first.changed",
										summary: "Watch a fixture repository.",
										arguments: {
											repo: { type: "string", description: "Repository slug." },
										},
									},
								],
							},
						},
					},
				},
			},
		}
		const calls: Array<{
			url: string | Array<string> | undefined
			method: string
			cursor: string | undefined
			authorized: boolean
		}> = []
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		let subscription: { readonly url: string; readonly secret: string } | null = null
		const signed = (
			eventId: string,
			payload: unknown,
			options?: { readonly subscriptionId?: string; readonly secret?: string },
		) => {
			if (subscription === null || worker === undefined) {
				throw new Error("The fixture subscription is missing.")
			}
			const body = JSON.stringify(payload)
			const timestamp = Math.floor(Date.now() / 1000)
			const secret = options?.secret ?? subscription.secret
			const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
				.update(`${eventId}.${timestamp}.${body}`)
				.digest("base64")
			return fetch(new URL(new URL(subscription.url).pathname, worker.baseUrl), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"webhook-id": eventId,
					"webhook-timestamp": String(timestamp),
					"webhook-signature": `v1,${signature}`,
					"x-mcp-subscription-id": options?.subscriptionId ?? "fixture-mcp-lease",
				},
				body,
				signal,
			})
		}
		const proxy = createServer((request, response) => {
			const reply = async () => {
				const body = JSON.parse((await buffer(request)).toString("utf8")) as {
					id: string
					method: string
					params?: { cursor?: string; delivery?: { url: string; secret: string } }
				}
				calls.push({
					url: request.headers["x-fixture-provider-url"],
					method: body.method,
					cursor: body.params?.cursor,
					authorized: request.headers.authorization === `Bearer ${token}`,
				})
				let result: Schema.JsonObject
				switch (body.method) {
					case "server/discover":
						result = { capabilities: { events: {} } }
						break
					case "events/list":
						result =
							body.params?.cursor === undefined
								? {
										events: [
											{ name: "first.changed", delivery: ["webhook"] },
											{ name: "poll.changed", delivery: ["poll"] },
										],
										nextCursor: "opaque:second",
									}
								: { events: [{ name: "second.changed", delivery: ["webhook"] }] }
						break
					case "events/subscribe": {
						const delivery = body.params?.delivery
						if (delivery === undefined || !delivery.secret.startsWith("whsec_")) {
							throw new Error("The fixture expected a signed callback configuration.")
						}
						subscription = delivery
						const challenge = await signed("fixture-challenge", {
							type: "verification",
							challenge: "check-this-subscription",
						})
						expect(challenge.status).toBe(200)
						expect(await challenge.json()).toEqual({ challenge: "check-this-subscription" })
						result = {
							subscriptionId: "fixture-mcp-lease",
							refreshBefore: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
							replay: "unsupported",
						}
						break
					}
					case "events/unsubscribe":
						result = {}
						break
					default:
						response.writeHead(400).end("Unexpected MCP method.")
						return
				}
				response
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }))
			}
			void reply().catch((error: unknown) => {
				response.writeHead(502).end(error instanceof Error ? error.message : String(error))
			})
		})
		try {
			proxy.listen(0, "127.0.0.1")
			await once(proxy, "listening")
			const address = proxy.address()
			if (address === null || typeof address === "string") {
				throw new Error("Missing MCP event discovery fixture port.")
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
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const workspace = await api.createResource("/v1/workspaces", { name: "Other workspace" })
			const vault = await api.createResource("/v1/vaults", { display_name: "MCP credentials" })
			const credentialPath = `/v1/vaults/${vault.id}/credentials`
			const credential = await api.createResource(credentialPath, {
				display_name: "Scoped MCP token",
				auth: {
					type: "static_secret",
					token,
					scope: { match: "exact", targets: [serverUrl] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const discover = (url = serverUrl, headers?: Record<string, string>) =>
				api.apiJson("/v1/inbound_bindings/mcp_events", {
					method: "POST",
					body: {
						mcp_server_url: url,
						credential: { vault_id: vault.id, credential_id: credential.id },
					},
					...(headers === undefined ? {} : { headers }),
					signal,
				})
			expect((await discover(serverUrl, { [WORKSPACE_HEADER]: workspace.id })).status).toBe(400)
			expect((await discover(origin + "/different")).status).toBe(400)
			expect(calls).toEqual([])
			// An unknown profile can discover supported events when custody allows it.
			expect(await discover()).toEqual({
				status: 200,
				body: { events: ["first.changed", "second.changed"] },
			})
			expect(calls).toEqual([
				{ url: serverUrl, method: "server/discover", cursor: undefined, authorized: true },
				{ url: serverUrl, method: "events/list", cursor: undefined, authorized: true },
				{ url: serverUrl, method: "events/list", cursor: "opaque:second", authorized: true },
			])

			const automation = await api.createResource("/v1/automations", {
				name: "Record a webhook delivery",
				start: "done",
				nodes: { done: { type: "end", result: "{{trigger.body.data.record}}" } },
			})
			const management = "/v1/inbound_bindings/mcp_events/subscriptions"
			const registration = {
				automation_id: automation.id,
				mcp_server_url: serverUrl,
				credential: { vault_id: vault.id, credential_id: credential.id },
				event: "first.changed",
				definition: validatedDefinition,
			}
			// An unknown profile (no validated curated or custom definition) cannot start managed registration.
			expect(
				(
					await api.apiJson(management, {
						method: "POST",
						body: {
							automation_id: automation.id,
							mcp_server_url: serverUrl,
							credential: { vault_id: vault.id, credential_id: credential.id },
							event: "first.changed",
						},
						signal,
					})
				).status,
			).toBe(400)
			// Invalid arguments declared by the profile's editor hints are rejected before transport.
			expect(
				(
					await api.apiJson(management, {
						method: "POST",
						body: { ...registration, arguments: { repo: 123 } },
						signal,
					})
				).status,
			).toBe(400)
			expect(calls).toHaveLength(3)

			const create = (event = registration.event, workspaceId?: string) =>
				api.apiJson<{ id: string }>(management, {
					method: "POST",
					body: { ...registration, event, arguments: { repo: "acme/app" } },
					headers: {
						"idempotency-key": "same-managed-binding",
						...(workspaceId === undefined ? {} : { [WORKSPACE_HEADER]: workspaceId }),
					},
					signal,
				})
			expect((await create(registration.event, workspace.id)).status).toBe(404)
			expect(calls).toHaveLength(3)
			const created = await create()
			expect(created.status).toBe(202)
			const path = `${management}/${created.body.id}`
			const binding = () => api.apiJson(path, { signal })
			await expect.poll(binding, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: { status: "active", event: registration.event },
			})
			expect((await create()).body.id).toBe(created.body.id)
			expect((await create("second.changed")).status).toBe(409)
			const methods = () => calls.map(({ method }) => method)
			expect(methods()).toEqual([
				"server/discover",
				"events/list",
				"events/list",
				"server/discover",
				"events/list",
				"events/list",
				"events/subscribe",
			])
			const event = {
				eventId: "fixture-event",
				name: registration.event,
				timestamp: "2026-12-11T00:00:00Z",
				data: { record: "delivered to the workflow" },
				cursor: null,
			}
			// Wrong binding header and invalid signature are refused before workflow execution.
			expect(
				(
					await signed(
						"wrong-sub",
						{ ...event, eventId: "wrong-sub" },
						{ subscriptionId: "other-lease" },
					)
				).status,
			).toBe(401)
			expect(
				(
					await signed(
						"bad-sig",
						{ ...event, eventId: "bad-sig" },
						{ secret: "whsec_" + Buffer.alloc(32, 9).toString("base64") },
					)
				).status,
			).toBe(401)
			const first = await signed(event.eventId, event)
			expect(first.status).toBe(200)
			const receipt: unknown = await first.json()
			expect(await (await signed(event.eventId, event)).json()).toEqual(receipt)
			const history = () => api.apiJson(`/v1/automations/${automation.id}/runs`, { signal })
			await expect.poll(history, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: {
					data: [
						{
							status: "succeeded",
							result: "delivered to the workflow",
							session_id: null,
						},
					],
				},
			})
			expect(
				(
					await api.apiJson(path, {
						method: "DELETE",
						headers: { [WORKSPACE_HEADER]: workspace.id },
						signal,
					})
				).status,
			).toBe(404)
			expect((await api.apiJson(path, { method: "DELETE", signal })).status).toBe(200)
			await expect.poll(binding, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: { status: "revoked", cleanup: "removed" },
			})
			expect((await signed("after-revoke", { ...event, eventId: "after-revoke" })).status).toBe(404)
			expect(methods().slice(7)).toEqual(["events/unsubscribe"])
			expect(calls.every(({ authorized, url }) => authorized && url === serverUrl)).toBe(true)

			expect(
				(await api.apiJson(`${credentialPath}/${credential.id}`, { method: "DELETE", signal }))
					.status,
			).toBe(200)
			expect((await discover()).status).toBe(400)
			expect(calls).toHaveLength(8)
		} finally {
			await worker?.stop()
			await new Promise<void>((resolve) => {
				proxy.close(() => resolve())
			})
		}
	},
)
