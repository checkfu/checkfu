import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionTokenSigningSecret } from "../src/Http/SessionsHandlers.ts"
import { verifySessionToken } from "../src/Session/SessionToken.ts"
import {
	AUTH_HEADERS,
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
						readonly stop_reason: string | null
					}
					expect(run.type).toBe("session_run")
					expect(run.status).toBe("idle")
					expect(run.stop_reason).toBe("end_turn")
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
				}).pipe(Effect.provide(world.layer), Effect.scoped),
			)
		} finally {
			await world.closeAll()
		}
	})
})
