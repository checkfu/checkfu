import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Layer from "effect/Layer"
import { describe, expect, it } from "vitest"
import { AgentsLive } from "../src/Http/AgentsHandlers.ts"
import { CheckfuApi } from "../src/Http/Api.ts"
import { AuthenticationLive } from "../src/Http/ApiKeyAuth.ts"
import { makeApiHandler, makeApiHandlerFor } from "../src/Http/Router.ts"
import { SessionsLive, SseKeepaliveInterval } from "../src/Http/SessionsHandlers.ts"
import {
	resolveSessionTokenSigningSecret,
	SessionTokenSigningSecret,
	verifyConfiguredSessionToken,
} from "../src/Http/SessionTokenAuth.ts"
import { WorkspaceScopeLive } from "../src/Http/WorkspaceContext.ts"
import { verifySessionToken } from "../src/Session/SessionToken.ts"
import {
	deriveWebhookSigningSecret,
	makeWebhookMasterKey,
	WebhookSigningMasterKey,
} from "../src/Webhooks/WebhookSigning.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

describe("Ergonomic API surface (optional environment_id, /runs, /token, /fork)", () => {
	it("creates sessions without environment_id, runs synchronously with wait=true, mints ses_tok_, and forks", async () => {
		const secret = "test-ergonomic-session-token-secret"
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Answer: 42", 8, 4),
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionTokenSigningSecret, secret),
					)
					const agentRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Ergonomic Agent", model: "claude-sonnet-4-6" },
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { readonly id: string }

					// 1. Create two sessions WITHOUT environment_id — both resolve the same auto-created default env
					const sess1Res = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, title: "Default Env Session 1" },
					})
					expect(sess1Res.status).toBe(201)
					const sess1 = (yield* Effect.promise(() => sess1Res.json())) as {
						readonly id: string
						readonly environment_id: string
					}
					expect(sess1.environment_id.startsWith("env_")).toBe(true)

					const sess2Res = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, title: "Default Env Session 2" },
					})
					expect(sess2Res.status).toBe(201)
					const sess2 = (yield* Effect.promise(() => sess2Res.json())) as {
						readonly environment_id: string
					}
					expect(sess2.environment_id).toBe(sess1.environment_id)

					// 2. Mint browser-safe ses_tok_ session token
					const tokRes = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${sess1.id}/token`,
						headers: AUTH_HEADERS,
						body: { scopes: ["events:read", "actions:respond"], ttl_seconds: 600 },
					})
					expect(tokRes.status).toBe(201)
					const tok = (yield* Effect.promise(() => tokRes.json())) as {
						readonly type: string
						readonly token: string
						readonly session_id: string
						readonly scopes: ReadonlyArray<string>
					}
					expect(tok.type).toBe("session_token")
					expect(tok.token.startsWith("ses_tok_")).toBe(true)
					expect(tok.session_id).toBe(sess1.id)
					const verified = yield* Effect.promise(() => verifySessionToken(tok.token, secret))
					expect(verified).not.toBeNull()
					expect(verified?.sessionId).toBe(sess1.id)
					expect(verified?.scopes).toEqual(["events:read", "actions:respond"])

					// 3. Single-call POST /v1/sessions/:id/runs with wait: true
					const runRes = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${sess1.id}/runs`,
						headers: AUTH_HEADERS,
						body: { prompt: "What is 6 * 7?", wait: true, timeout_ms: 10_000 },
					})
					expect(runRes.status).toBe(201)
					const run = (yield* Effect.promise(() => runRes.json())) as {
						readonly type: string
						readonly status: string
						readonly text: string | null
						readonly stop_reason: { readonly type: string } | null
					}
					expect(run.type).toBe("session_run")
					expect(run.status).toBe("completed")
					expect(run.stop_reason).toEqual({ type: "end_turn" })
					expect(run.text).toBe("Answer: 42")

					// 4. POST /v1/sessions/:id/fork
					const forkRes = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${sess1.id}/fork`,
						headers: AUTH_HEADERS,
						body: { at_seq: 2, title: "Forked Branch" },
					})
					expect(forkRes.status).toBe(201)
					const forked = (yield* Effect.promise(() => forkRes.json())) as {
						readonly id: string
						readonly environment_id: string
						readonly title: string | null
						readonly metadata: Readonly<Record<string, string>>
					}
					expect(forked.id).not.toBe(sess1.id)
					expect(forked.environment_id).toBe(sess1.environment_id)
					expect(forked.title).toBe("Forked Branch")
					expect(forked.metadata["forked_from_session_id"]).toBe(sess1.id)
					expect(forked.metadata["forked_at_seq"]).toBe("2")

					const post = (path: string) =>
						sendRequest(fetch, { method: "POST", path, headers: AUTH_HEADERS })
					expect((yield* post(`/v1/sessions/${sess1.id}/fork`)).status).toBe(201)
					expect((yield* post(`/v1/sessions/${sess1.id}/compact`)).status).toBe(200)
					expect((yield* post(`/v1/sessions/${sess1.id}`)).status).toBe(400)
				}).pipe(Effect.provide(world.layer), Effect.scoped),
			)
		} finally {
			await world.closeAll()
		}
	})

	it("revokes a session's tokens: every earlier one answers 401 and its open stream ends, a later one works, and a token cannot revoke", async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Answer: 42", 8, 4),
		)
		const keepalive = Layer.succeed(SseKeepaliveInterval, "50 millis")
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionTokenSigningSecret, "test-revoke-session-token-secret"),
					)
					const sess = yield* createIdleSession(fetch)
					const mint = Effect.gen(function* () {
						const minted = yield* sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${sess.id}/token`,
							headers: AUTH_HEADERS,
							body: { scopes: ["events:read"] },
						})
						expect(minted.status).toBe(201)
						return ((yield* Effect.promise(() => minted.json())) as { readonly token: string })
							.token
					})
					const get = (token: string, path: string) =>
						sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${sess.id}/${path}`,
							headers: { authorization: `Bearer ${token}` },
						})
					const read = (token: string) =>
						Effect.map(get(token, "events"), (response) => response.status)
					const revoke = (headers: Readonly<Record<string, string>>) =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${sess.id}/token/revoke`,
							headers,
						})

					const earlier = yield* mint
					expect(yield* read(earlier)).toBe(200)
					// a caller that holds only a token cannot revoke
					expect((yield* revoke({ authorization: `Bearer ${earlier}` })).status).toBe(403)
					expect(yield* read(earlier)).toBe(200)

					const open = yield* get(earlier, "events/stream")
					expect(open.status).toBe(200)
					const ended = yield* Effect.forkChild(Effect.promise(() => open.text()))
					yield* Effect.sleep("200 millis")
					expect(ended.pollUnsafe()).toBeUndefined()
					const revoked = yield* revoke(AUTH_HEADERS)
					expect(revoked.status).toBe(200)
					const said = (yield* Effect.promise(() => revoked.json())) as {
						readonly type: string
						readonly session_id: string
					}
					expect(said).toMatchObject({ type: "session_token_revocation", session_id: sess.id })
					expect(yield* read(earlier)).toBe(401)
					yield* Fiber.join(ended).pipe(Effect.timeout("3 seconds"))

					const later = yield* mint
					expect(yield* read(later)).toBe(200)
					expect(yield* read(earlier)).toBe(401)
				}).pipe(Effect.scoped, Effect.provide([world.layer, keepalive])),
			)
		} finally {
			await world.closeAll()
		}
	})

	it("derives ses_tok_ secret from WebhookSigningMasterKey by default and fails closed when unconfigured", async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const sessionsApi = HttpApi.make(CheckfuApi.identifier)
			.add(CheckfuApi.groups.agents, CheckfuApi.groups.sessions)
			.annotateMerge(CheckfuApi.annotations)
		const makeSessionsHandler = makeApiHandlerFor(
			HttpApiBuilder.layer(sessionsApi).pipe(
				Layer.provide([AgentsLive, SessionsLive]),
				Layer.provide([
					WorkspaceScopeLive,
					AuthenticationLive.pipe(Layer.provide([Mac.layerWebCrypto, Digest.layerWebCrypto])),
				]),
			),
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					// 1. Default handler with WebhookSigningMasterKey + Mac and NO SessionTokenSigningSecret override
					const { fetch } = yield* makeApiHandler
					const agentRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Derived Token Agent", model: "claude-sonnet-4-6" },
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { readonly id: string }
					const sessRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id },
					})
					expect(sessRes.status).toBe(201)
					const sess = (yield* Effect.promise(() => sessRes.json())) as { readonly id: string }

					const tokRes = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${sess.id}/token`,
						headers: AUTH_HEADERS,
						body: { scopes: ["events:read"], ttl_seconds: 300 },
					})
					expect(tokRes.status).toBe(201)
					const tok = (yield* Effect.promise(() => tokRes.json())) as { readonly token: string }
					expect(tok.token.startsWith("ses_tok_")).toBe(true)

					// Must NEVER verify with the former hardcoded public literal or empty secret
					expect(
						yield* Effect.promise(() =>
							verifySessionToken(tok.token, "checkfu-session-token-signing-secret"),
						),
					).toBeNull()
					expect(yield* Effect.promise(() => verifySessionToken(tok.token, ""))).toBeNull()

					// Must verify with the domain-separated secret derived from WebhookSigningMasterKey
					const mac = yield* Mac.Mac
					const { key } = yield* WebhookSigningMasterKey
					const derived = yield* deriveWebhookSigningSecret(mac, yield* key, {
						webhookId: "session-token",
						secretRevision: 1,
						secretSalt: "session-token",
					})
					const verified = yield* Effect.promise(() => verifySessionToken(tok.token, derived))
					expect(verified).not.toBeNull()
					expect(verified?.sessionId).toBe(sess.id)
					expect(verified?.scopes).toEqual(["events:read"])
					expect(yield* resolveSessionTokenSigningSecret).toBe(derived)
					expect(yield* verifyConfiguredSessionToken(tok.token)).toEqual(verified)

					// 2. SessionsLive with neither SessionTokenSigningSecret nor WebhookSigningMasterKey fails closed (500)
					type SessionsServices = Effect.Services<typeof makeSessionsHandler>
					const unconfigured = yield* Effect.updateContext(
						makeSessionsHandler,
						(ctx: Context.Context<SessionsServices | WebhookSigningMasterKey | Mac.Mac>) =>
							Context.omit(Mac.Mac)(Context.omit(WebhookSigningMasterKey)(ctx)),
					)
					const unconfiguredRes = yield* sendRequest(unconfigured.fetch, {
						method: "POST",
						path: `/v1/sessions/${sess.id}/token`,
						headers: AUTH_HEADERS,
						body: { scopes: ["events:read"] },
					})
					expect(unconfiguredRes.status).toBe(500)
					expect(
						yield* Effect.updateContext(
							verifyConfiguredSessionToken(tok.token),
							(ctx: Context.Context<WebhookSigningMasterKey | Mac.Mac>) =>
								Context.omit(Mac.Mac)(Context.omit(WebhookSigningMasterKey)(ctx)),
						),
					).toBeNull()

					// 3. Empty master key also fails closed (500)
					const emptyMaster = yield* makeApiHandler.pipe(
						Effect.provideService(WebhookSigningMasterKey, { key: makeWebhookMasterKey("") }),
					)
					const emptyMasterRes = yield* sendRequest(emptyMaster.fetch, {
						method: "POST",
						path: `/v1/sessions/${sess.id}/token`,
						headers: AUTH_HEADERS,
						body: { scopes: ["events:read"] },
					})
					expect(emptyMasterRes.status).toBe(500)
				}).pipe(Effect.provide(world.layer), Effect.scoped),
			)
		} finally {
			await world.closeAll()
		}
	})
})
