import { expect, it } from "@effect/vitest"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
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
					// A client that adds a fresh Idempotency-Key to every write still gets the key's one Session.
					const withHeader = yield* create({ key: "customer-44" }, { "idempotency-key": "auto-1" })
					expect(withHeader.status).toBe(201)
					const withOtherHeader = yield* create(
						{ key: "customer-44" },
						{ "idempotency-key": "auto-2" },
					)
					expect(withOtherHeader.status).toBe(201)
					expect((yield* json<Session>(withOtherHeader)).id).toBe(
						(yield* json<Session>(withHeader)).id,
					)
					const fetchWithContext = Effect.runPromiseWith(yield* Effect.context<never>())
					const sdk = new Checkfu({
						baseURL: "http://localhost",
						apiKey: TEST_API_KEY,
						maxRetries: 0,
						fetch: async (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							return fetchWithContext(
								sendRequest(fetch, {
									method: request.method,
									path: url.pathname + url.search,
									rawBody: await request.text(),
									headers: Object.fromEntries(request.headers),
								}),
							)
						},
					})
					const sdkIds = yield* Effect.promise(async () => {
						const params = {
							agent: pinned.agent.id,
							environment_id: source.environment_id,
							key: "thread_8841",
						}
						const first = await sdk.sessions.create(params)
						const second = await sdk.sessions.create(params)
						return [first.id, second.id]
					})
					expect(new Set(sdkIds).size).toBe(1)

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
					const now = yield* json<Session>(later)
					expect(now).toMatchObject({ turn: 1, usage: { input_tokens: 1, output_tokens: 1 } })
					expect(providerCalls).toBe(1)
					for (const title of ["First", "Second"]) {
						const repeated = yield* create(
							{
								key: "customer-42",
								title,
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: "Again" }] },
								],
							},
							{ "idempotency-key": "auto-3" },
						)
						expect([repeated.status, yield* json<Session>(repeated)]).toEqual([201, now])
					}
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

it(
	"gives a key a new session after its session is archived or deleted, and never reuses a deleted session's ID",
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
					const message = (text: string) => [
						{ type: "user.message", content: [{ type: "text", text }] },
					]
					const create = (
						body: {
							readonly key?: string
							readonly title?: string
							readonly initial_events?: ReturnType<typeof message>
						},
						headers: { readonly "idempotency-key"?: string } = {},
					) =>
						sendRequest(fetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: { ...AUTH_HEADERS, ...headers },
							body: { agent: pinned.agent.id, environment_id: source.environment_id, ...body },
						})
					const act = (method: "POST" | "DELETE", path: string) =>
						sendRequest(fetch, { method, path, headers: AUTH_HEADERS })
					const byKey = (query: string) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method: "GET",
								path: `/v1/sessions?${query}`,
								headers: AUTH_HEADERS,
							}),
							(response) => json<{ readonly data: ReadonlyArray<Session> }>(response),
						).pipe(Effect.map(({ data }) => data.map(({ id }) => id)))

					const first = yield* json<Session>(yield* create({ key: "thread-1" }))
					expect((yield* act("POST", `/v1/sessions/${first.id}/archive`)).status).toBe(200)

					const second = yield* create({ key: "thread-1", initial_events: message("New") })
					expect(second.status).toBe(201)
					const reopened = yield* json<Session>(second)
					expect(reopened.id).not.toBe(first.id)
					expect(reopened.key).toBe("thread-1")
					yield* waitForSession(fetch, reopened.id, (s) => s.status === "idle" && s.turn === 1)
					expect(providerCalls).toBe(1)
					expect(yield* byKey("key=thread-1")).toEqual([reopened.id])
					expect(
						(yield* json<Session>(yield* create({ key: "thread-1", title: "Again" }))).id,
					).toBe(reopened.id)

					expect((yield* act("DELETE", `/v1/sessions/${reopened.id}`)).status).toBe(200)
					expect(yield* byKey("key=thread-1")).toEqual([])
					expect(yield* byKey("key=thread-1&include_archived=true")).toEqual([first.id])
					const third = yield* json<Session>(yield* create({ key: "thread-1" }))
					expect([first.id, reopened.id]).not.toContain(third.id)
					expect(yield* byKey("key=thread-1")).toEqual([third.id])

					const keyed = { title: "Retried" }
					const once = yield* json<Session>(
						yield* create(keyed, { "idempotency-key": "create-once" }),
					)
					expect((yield* act("DELETE", `/v1/sessions/${once.id}`)).status).toBe(200)
					const retried = yield* create(keyed, { "idempotency-key": "create-once" })
					expect(retried.status).toBe(409)
					expect((yield* act("POST", `/v1/sessions/${once.id}/archive`)).status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)
