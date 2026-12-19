import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makePiDurableTestLayer,
	makeAssistantReply,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

it("starts each new session of an agent with the agent's default spend limit unless the session sets its own, and pins it per version", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				type Agent = {
					readonly id: string
					readonly version: number
					readonly default_model_spend_limit_micro_usd?: number
				}
				type Session = { readonly id: string; readonly model_spend_limit_micro_usd?: number }

				const agent = yield* call<Agent>("POST", "/v1/agents", {
					name: "Capped",
					model: "gpt-4o-mini",
					default_model_spend_limit_micro_usd: 5000,
				})
				expect(agent.status).toBe(201)
				expect(agent.body.default_model_spend_limit_micro_usd).toBe(5000)
				const env = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Env",
				})
				const session = (
					body: {
						readonly model_spend_limit_micro_usd?: number
						readonly agent?: {
							readonly type: "agent"
							readonly id: string
							readonly version: number
						}
					} = {},
				) =>
					call<Session>("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
						...body,
					})

				const inherited = yield* session()
				expect(inherited.status).toBe(201)
				expect(inherited.body.model_spend_limit_micro_usd).toBe(5000)
				const own = yield* session({ model_spend_limit_micro_usd: 200 })
				expect(own.body.model_spend_limit_micro_usd).toBe(200)

				const same = yield* call<Agent>("POST", `/v1/agents/${agent.body.id}`, {
					default_model_spend_limit_micro_usd: 5000,
				})
				expect(same.body.version).toBe(1)
				const cleared = yield* call<Agent>("POST", `/v1/agents/${agent.body.id}`, {
					default_model_spend_limit_micro_usd: null,
				})
				expect(cleared.body.version).toBe(2)
				expect(cleared.body.default_model_spend_limit_micro_usd).toBeUndefined()
				const unbounded = yield* session()
				expect(unbounded.body.model_spend_limit_micro_usd).toBeUndefined()
				// A session pinned to version 1 still starts with that version's default.
				const pinned = yield* session({ agent: { type: "agent", id: agent.body.id, version: 1 } })
				expect(pinned.status).toBe(201)
				expect(pinned.body.model_spend_limit_micro_usd).toBe(5000)
				// The limit an inheriting session started with stays with it.
				const kept = yield* call<Session>("GET", `/v1/sessions/${inherited.body.id}`)
				expect(kept.body.model_spend_limit_micro_usd).toBe(5000)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
