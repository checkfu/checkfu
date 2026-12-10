import { createHmac } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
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
