import { MAX_PENDING_USER_MESSAGES } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it(
	"lists and cancels the messages waiting behind a running turn, and holds up to the cap before 429",
	{ timeout: 30_000 },
	async () => {
		const entered = Promise.withResolvers<void>()
		const resume = Promise.withResolvers<void>()
		const world = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Done", 1, 1),
			{
				beforePrepare: () =>
					Effect.promise(async () => {
						entered.resolve()
						await resume.promise
					}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const send = (text: string) =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
						})
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					expect((yield* send("start")).status).toBe(200)
					yield* Effect.promise(() => entered.promise)

					const queued = yield* Effect.forEach(
						Array.from({ length: MAX_PENDING_USER_MESSAGES }, (_, index) => `wait ${index + 1}`),
						(text) => Effect.map(send(text), (response) => response.status),
					)
					expect(queued).toEqual(queued.map(() => 200))
					const full = yield* send("one too many")
					expect(full.status).toBe(429)
					const refused = yield* json<{
						readonly error: { readonly code?: string; readonly message: string }
					}>(full)
					expect(refused.error.code).toBe("session_queue_full")
					expect(refused.error.message).toContain(`${MAX_PENDING_USER_MESSAGES} messages waiting`)

					const listed = yield* json<{
						readonly data: ReadonlyArray<{
							readonly type: string
							readonly id: string
							readonly turn: number
							readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>
						}>
						readonly next_page: string | null
					}>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/inputs`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(listed.next_page).toBeNull()
					expect(listed.data).toHaveLength(MAX_PENDING_USER_MESSAGES)
					expect(listed.data[0]).toMatchObject({
						type: "session_input",
						turn: 2,
						content: [{ type: "text", text: "wait 1" }],
					})
					expect(listed.data.at(-1)?.content).toEqual([
						{ type: "text", text: `wait ${MAX_PENDING_USER_MESSAGES}` },
					])

					const first = listed.data[0]?.id ?? ""
					const cancel = () =>
						sendRequest(fetch, {
							method: "DELETE",
							path: `/v1/sessions/${session.id}/inputs/${first}`,
							headers: AUTH_HEADERS,
						})
					const cancelled = yield* cancel()
					expect(cancelled.status).toBe(200)
					expect(yield* json(cancelled)).toEqual({ type: "session_input_cancelled", id: first })
					expect((yield* cancel()).status).toBe(404)
					const after = yield* json<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/inputs`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(after.data.map((input) => input.id)).not.toContain(first)
					expect(after.data).toHaveLength(MAX_PENDING_USER_MESSAGES - 1)
					const events = yield* json<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events?limit=100`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(events.data.map((event) => event.id)).not.toContain(first)
					expect((yield* send("room again")).status).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			resume.resolve()
			await world.closeAll()
		}
	},
)

it(
	"tells an open stream that a queued message was taken back, and the event list agrees",
	{ timeout: 30_000 },
	async () => {
		const entered = Promise.withResolvers<void>()
		const resume = Promise.withResolvers<void>()
		const world = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Done", 1, 1),
			{
				beforePrepare: () =>
					Effect.promise(async () => {
						entered.resolve()
						await resume.promise
					}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const send = (text: string) =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
						})
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					expect((yield* send("start")).status).toBe(200)
					yield* Effect.promise(() => entered.promise)
					const stream = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const queued = yield* json<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						yield* send("take me back"),
					)
					const taken = queued.data[0]?.id ?? ""
					const cancelled = yield* sendRequest(fetch, {
						method: "DELETE",
						path: `/v1/sessions/${session.id}/inputs/${taken}`,
						headers: AUTH_HEADERS,
					})
					expect(cancelled.status).toBe(200)
					const frames = yield* Effect.promise(() =>
						readSseUntil(stream, (event) => event.type === "user.message_cancelled"),
					)
					expect(frames.map((frame) => frame.data.id)).toContain(taken)
					const mark = frames.at(-1)?.data
					expect(mark).toMatchObject({ type: "user.message_cancelled", cancelled_event_id: taken })

					const listed = yield* json<{
						readonly data: ReadonlyArray<{ readonly id: string; readonly type: string }>
					}>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events?limit=100`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(listed.data.map((event) => event.id)).not.toContain(taken)
					expect(listed.data.filter((event) => event.type === "user.message_cancelled")).toEqual([
						mark,
					])
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			resume.resolve()
			await world.closeAll()
		}
	},
)
