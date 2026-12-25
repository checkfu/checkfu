import { serve } from "@emulators/core"
import googleChat from "@checkfu/integrations/services/google-chat"
import {
	channelSigningKeys,
	fakeService,
	signedChannelDelivery,
} from "@checkfu/integrations/testing"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const decodeAssertion = Schema.decodeUnknownSync(
	Schema.Struct({
		header: Schema.fromJsonString(
			Schema.Struct({ alg: Schema.String, typ: Schema.String, kid: Schema.String }),
		),
		claims: Schema.fromJsonString(
			Schema.Struct({
				iss: Schema.String,
				scope: Schema.String,
				aud: Schema.String,
				iat: Schema.Int,
				exp: Schema.Int,
			}),
		),
	}),
)
type Assertion = ReturnType<typeof decodeAssertion>
const text = (part: string) => Result.getOrThrow(Base64Url.decodeString(part))

it(
	"admits a Google Chat direct message and replies in its thread with a bearer minted from a service account key",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const projectNumber = "123456789012"
		const clientEmail = "chat-app@fixture-project.iam.gserviceaccount.com"
		const tokenOrigin = "https://oauth2.googleapis.com"
		const tokenUrl = `${tokenOrigin}/token`
		const scope = "https://www.googleapis.com/auth/chat.bot"
		const keysUrl =
			"https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com"
		const minted = "minted-workerd-chat-bearer"
		const keys = await channelSigningKeys("google-chat")
		if (keys === null) {
			throw new Error("Google Chat has no token proof.")
		}
		const account = await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign", "verify"],
		)
		const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", account.privateKey))
		const pem =
			btoa(String.fromCharCode(...der))
				.match(/.{1,64}/gu)
				?.join("\n") ?? ""
		const keyFile = btoa(
			JSON.stringify({
				type: "service_account",
				private_key_id: "workerd-key-1",
				private_key: `-----BEGIN PRIVATE KEY-----\n${pem}\n-----END PRIVATE KEY-----\n`,
				client_email: clientEmail,
				token_uri: "https://elsewhere.example.com/token",
			}),
		)
		const service = fakeService(googleChat, {
			credentials: { service_account: { access_token: minted } },
		})
		const assertions: Array<Assertion["claims"]> = []
		let keyFetches = 0
		let malformedKeys = true
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const upstream = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (upstream?.href === keysUrl) {
					keyFetches += 1
					return new Response(
						malformedKeys
							? JSON.stringify({
									"fixture-key-1": "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
								})
							: keys.keyDocument,
						{ headers: { "content-type": "application/json" } },
					)
				}
				if (upstream?.href === tokenUrl && request.method === "POST") {
					expect(request.headers.get("authorization")).toBeNull()
					const form = new URLSearchParams(await request.text())
					expect([...form.keys()]).toEqual(["grant_type", "assertion"])
					expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer")
					const [header = "", claims = "", signature = ""] = (form.get("assertion") ?? "").split(
						".",
					)
					expect(
						await crypto.subtle.verify(
							"RSASSA-PKCS1-v1_5",
							account.publicKey,
							new Uint8Array(Result.getOrThrow(Base64Url.decode(signature))),
							new TextEncoder().encode(`${header}.${claims}`),
						),
					).toBe(true)
					const read = decodeAssertion(
						{ header: text(header), claims: text(claims) },
						{ onExcessProperty: "error" },
					)
					expect(read.header).toEqual({ alg: "RS256", typ: "JWT", kid: "workerd-key-1" })
					assertions.push(read.claims)
					return Response.json({ token_type: "Bearer", expires_in: 3599, access_token: minted })
				}
				if (upstream === null) {
					return new Response(null, { status: 404 })
				}
				const headers = new Headers(request.headers)
				headers.delete("x-fixture-provider-url")
				return service(
					new Request(upstream, { method: request.method, headers, body: await request.text() }),
				)
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The Google Chat fixture did not bind a port.")
		}
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Chat reply",
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: tokenOrigin,
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
					stack: "InboundRegistrationFixture",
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
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Chat agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Chat environment" }),
				api.createResource("/v1/vaults", { display_name: "Chat vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: keyFile,
					scope: { match: "prefix", targets: [tokenUrl] },
					send: { type: "jwt_bearer" },
				},
			})
			const binding = await api.createResource<{ id: string; path: string; bot_user_id: string }>(
				"/v1/inbound_channels",
				{
					type: "google-chat",
					space: projectNumber,
					settings: { project_number: projectNumber },
					agent_id: agent.id,
					environment_id: environment.id,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			expect(binding.bot_user_id).toBe(projectNumber)
			expect(assertions).toHaveLength(1)
			const [{ iat, exp, ...claims }] = assertions as [Assertion["claims"]]
			expect(claims).toEqual({ iss: clientEmail, scope, aud: tokenUrl })
			expect(exp - iat).toBe(3600)
			const deliver = async (text: string, audience = projectNumber) => {
				const signed = await signedChannelDelivery(
					"google-chat",
					{
						text,
						id: `spaces/dm-workerd/messages/${text.replaceAll(" ", "-")}`,
						space: "dm-workerd",
						thread: "spaces/dm-workerd/threads/workerd-thread",
					},
					"",
					{ jwt: { keys, audience } },
				)
				if (!signed.ok) {
					throw new Error(signed.reason)
				}
				return fetch(baseUrl + binding.path, {
					method: "POST",
					headers: Object.fromEntries(signed.request.headers),
					body: await signed.request.text(),
					signal,
				})
			}
			expect((await deliver("Malformed keys")).status).toBe(503)
			expect(keyFetches).toBe(1)
			malformedKeys = false
			expect(await (await deliver("Hello Chat")).json()).toEqual({ status: "accepted" })
			expect(keyFetches).toBe(2)
			expect((await deliver("Another project", "987654321098")).status).toBe(401)
			await model.waitForRequest((request) => request.lastUserText === "Hello Chat", 45_000)
			await expect.poll(() => service.calls.length, { timeout: 45_000 }).toBe(1)
			expect(service.calls[0]).toMatchObject({
				kind: "reply",
				credential: "service_account",
				url: "https://chat.googleapis.com/v1/spaces/dm-workerd/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD",
				body: { text: "Chat reply", thread: { name: "spaces/dm-workerd/threads/workerd-thread" } },
			})
			expect(assertions).toHaveLength(1)
		} finally {
			await worker?.stop()
			await model.close()
			await new Promise<void>((resolve) => {
				gateway.close(() => resolve())
				gateway.closeAllConnections()
			})
		}
	},
)
