import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface Session {
	readonly id: string
	readonly key?: string
	readonly title: string | null
	readonly turn: number
	readonly agent: { readonly id: string }
	readonly environment_id: string
}

it(
	"creates one session per key, returns it on a later create, and finds it by key",
	{ timeout: 30_000 },
	async () => {
		let providerCalls = 0
		const { layer, closeAll } = makePiDurableTestLayer(async (model) => {
			providerCalls += 1
			return makeAssistantReply(model, null, "Ready", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const source = yield* createIdleSession(fetch)
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json()) as Effect.Effect<A>
					const pinned = yield* json<Session>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${source.id}`,
							headers: AUTH_HEADERS,
						}),
					)
					const create = (
						body: {
							readonly key?: string
							readonly title?: string
							readonly if_exists?: "return" | "fail"
							readonly initial_events?: ReadonlyArray<{
								readonly type: "user.message"
								readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
							}>
						},
						headers: { readonly "idempotency-key"?: string } = {},
					) =>
						sendRequest(fetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, ...headers },
							body: { agent: pinned.agent.id, environment_id: source.environment_id, ...body },
						})
					const list = (query: string) =>
						sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions?${query}`,
							headers: AUTH_HEADERS,
						})

					expect(source).not.toHaveProperty("key")
					const first = yield* create({ key: "customer-42", title: "First" })
					expect(first.status).toBe(201)
					const created = yield* json<Session>(first)
					expect(created.key).toBe("customer-42")
					expect(created.title).toBe("First")

					const again = yield* create({ key: "customer-42", title: "Second" })
					expect(again.status).toBe(201)
					const returned = yield* json<Session>(again)
					expect(returned.id).toBe(created.id)
					expect(returned.title).toBe("First")

					const refused = yield* create({ key: "customer-42", if_exists: "fail" })
					expect(refused.status).toBe(409)
					expect(
						(yield* json<{ readonly error: { readonly code: string } }>(refused)).error.code,
					).toBe("session_key_taken")
					expect((yield* create({ key: "customer-43", if_exists: "fail" })).status).toBe(201)

					const found = yield* json<{ readonly data: ReadonlyArray<Session> }>(
						yield* list("key=customer-42"),
					)
					expect(found.data.map(({ id }) => id)).toEqual([created.id])
					expect(
						(yield* json<{ readonly data: ReadonlyArray<Session> }>(yield* list("key=nobody")))
							.data,
					).toEqual([])
					expect((yield* list("key=customer-42&title=First")).status).toBe(400)

					expect((yield* create({ if_exists: "fail" })).status).toBe(400)
					expect(
						(yield* create({ key: "customer-44" }, { "idempotency-key": "retry-1" })).status,
					).toBe(400)

					expect(providerCalls).toBe(0)
					const started = yield* create({
						key: "customer-42",
						initial_events: [{ type: "user.message", content: [{ type: "text", text: "Hi" }] }],
					})
					expect((yield* json<Session>(started)).id).toBe(created.id)
					yield* waitForSession(fetch, created.id, (s) => s.status === "idle" && s.turn === 1)
					const later = yield* create({
						key: "customer-42",
						initial_events: [{ type: "user.message", content: [{ type: "text", text: "Again" }] }],
					})
					expect((yield* json<Session>(later)).turn).toBe(1)
					expect(providerCalls).toBe(1)

					expect(
						(yield* sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${created.id}/archive`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)
					expect(
						(yield* json<{ readonly data: ReadonlyArray<Session> }>(yield* list("key=customer-42")))
							.data,
					).toEqual([])
					expect(
						(yield* json<{ readonly data: ReadonlyArray<Session> }>(
							yield* list("key=customer-42&include_archived=true"),
						)).data.map(({ id }) => id),
					).toEqual([created.id])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)
