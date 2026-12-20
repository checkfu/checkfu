import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionTokenSigningSecret } from "../src/Http/SessionTokenAuth.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

describe("who may call each operation (KIR-879)", () => {
	it("refuses a named key, a session token and a runner key at an operation that does not name them, before its handler runs", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionTokenSigningSecret, "test-access-session-token-secret"),
					)
					const call = (
						method: string,
						path: string,
						headers: Readonly<Record<string, string>>,
						body?: unknown,
					) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method,
								path,
								headers: { ...headers },
								...(body === undefined ? {} : { body }),
							})
							return {
								status: res.status,
								body: JSON.stringify(yield* Effect.promise(() => res.json())),
							}
						})
					const named = yield* call("POST", "/v1/api_keys", AUTH_HEADERS, { name: "operator" })
					expect(named.status).toBe(201)
					const namedKey = {
						authorization: `Bearer ${(JSON.parse(named.body) as { readonly secret: string }).secret}`,
					}

					const listed = yield* call("GET", "/v1/api_keys", namedKey)
					expect(listed.status).toBe(403)
					expect(listed.body).toContain("Only the deployment's root API key can list API keys.")
					// refused before the body is read: a malformed create is a 403, not a 400
					const malformed = yield* call("POST", "/v1/api_keys", namedKey, { name: 7 })
					expect(malformed.status).toBe(403)
					expect((yield* call("GET", "/v1/agents", namedKey)).status).toBe(200)

					const { id: session } = yield* createIdleSession(fetch)
					const minted = yield* call("POST", `/v1/sessions/${session}/token`, AUTH_HEADERS, {
						scopes: ["events:read"],
					})
					expect(minted.status).toBe(201)
					const sessionToken = {
						authorization: `Bearer ${(JSON.parse(minted.body) as { readonly token: string }).token}`,
					}
					expect((yield* call("GET", `/v1/sessions/${session}/events`, sessionToken)).status).toBe(
						200,
					)
					expect((yield* call("GET", `/v1/sessions/${session}`, sessionToken)).status).toBe(403)

					const environment = yield* call("POST", "/v1/environments", AUTH_HEADERS, {
						name: "Own machines",
						config: { type: "self_hosted" },
					})
					expect(environment.status, environment.body).toBe(201)
					const environmentId = (JSON.parse(environment.body) as { readonly id: string }).id
					const runner = yield* call(
						"POST",
						`/v1/environments/${environmentId}/runner_key`,
						AUTH_HEADERS,
					)
					expect(runner.status, runner.body).toBe(201)
					const runnerKey = {
						authorization: `Bearer ${(JSON.parse(runner.body) as { readonly key: string }).key}`,
					}
					expect((yield* call("GET", "/v1/agents", runnerKey)).status).toBe(401)
				}).pipe(Effect.provide(base.layer), Effect.scoped),
			)
		} finally {
			await base.closeAll()
		}
	})
})
