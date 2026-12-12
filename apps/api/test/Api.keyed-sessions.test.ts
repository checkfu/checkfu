import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface UpsertJson {
	readonly type: "session_upsert"
	readonly created: boolean
	readonly session: {
		readonly id: string
		readonly title: string | null
		readonly agent: { readonly id: string }
		readonly environment_id: string
	}
	readonly session_token: {
		readonly type: "session_token"
		readonly token: string
		readonly session_id: string
		readonly scopes: ReadonlyArray<string>
	} | null
}

const makeWorld = () => {
	const harness = makePiDurableTestLayer(async (model, context) => {
		const lastUserText = extractLastUserText(context) ?? ""
		return makeAssistantReply(model, null, `Echo: ${lastUserText}`, 3, 5)
	})
	const run = async <A, E>(
		body: (ctx: {
			readonly apiFetch: Effect.Success<typeof makeApiHandler>["fetch"]
			readonly call: (
				method: string,
				path: string,
				payload?: unknown,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		}) => Effect.Effect<A, E>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					return yield* body({
						apiFetch,
						call: (method, path, payload) =>
							Effect.gen(function* () {
								const res = yield* sendRequest(apiFetch, {
									method,
									path,
									headers: AUTH_HEADERS,
									...(payload === undefined ? {} : { body: payload }),
								})
								return {
									status: res.status,
									body: res.status === 204 ? null : yield* Effect.promise(() => res.json()),
								}
							}),
					})
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	}
	return { run }
}

describe("Keyed session upsert (PUT /v1/sessions/by-key/:session_key)", () => {
	it("creates on first call, reuses on subsequent calls, and optionally mints a scoped session token", async () => {
		const world = makeWorld()
		await world.run(({ call }) =>
			Effect.gen(function* () {
				const agentRes = yield* call("POST", "/v1/agents", {
					name: "Keyed Agent",
					model: "gpt-4o-mini",
				})
				expect(agentRes.status).toBe(201)
				const agent = agentRes.body as { readonly id: string }

				const envRes = yield* call("POST", "/v1/environments", { name: "Keyed Env" })
				expect(envRes.status).toBe(201)
				const env = envRes.body as { readonly id: string }

				const first = yield* call("PUT", "/v1/sessions/by-key/thread:sales-42", {
					agent: agent.id,
					environment_id: env.id,
					title: "Sales Thread 42",
					issue_token: true,
					token_scopes: ["events:read", "events:write"],
				})
				expect(first.status).toBe(200)
				const firstBody = first.body as UpsertJson
				expect(firstBody.type).toBe("session_upsert")
				expect(firstBody.created).toBe(true)
				expect(firstBody.session.title).toBe("Sales Thread 42")
				expect(firstBody.session_token?.token.startsWith("ses_tok_")).toBe(true)
				expect(firstBody.session_token?.session_id).toBe(firstBody.session.id)
				expect(firstBody.session_token?.scopes).toEqual(["events:read", "events:write"])

				const second = yield* call("PUT", "/v1/sessions/by-key/thread:sales-42", {
					agent: agent.id,
					issue_token: false,
				})
				expect(second.status).toBe(200)
				const secondBody = second.body as UpsertJson
				expect(secondBody.created).toBe(false)
				expect(secondBody.session.id).toBe(firstBody.session.id)
				expect(secondBody.session_token).toBeNull()

				const archived = yield* call("POST", `/v1/sessions/${firstBody.session.id}/archive`)
				expect(archived.status).toBe(200)

				const third = yield* call("PUT", "/v1/sessions/by-key/thread:sales-42", {
					agent: agent.id,
				})
				expect(third.status).toBe(200)
				const thirdBody = third.body as UpsertJson
				expect(thirdBody.created).toBe(true)
				expect(thirdBody.session.id).not.toBe(firstBody.session.id)
				expect(thirdBody.session.environment_id).toBe(env.id)
			}),
		)
	})
})
