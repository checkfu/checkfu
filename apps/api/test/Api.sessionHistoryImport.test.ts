import type { TranscriptContext } from "@earendil-works/pi-ai"
import { extractLastUserText } from "@checkfu/pi/testing/pi"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const textsOf = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		typeof message.content === "string"
			? [message.content]
			: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
	)

const say = (role: "user" | "assistant", text: string, at?: string) => ({
	role,
	content: [{ type: "text", text }],
	...(at === undefined ? {} : { at }),
})

const importHistory = (apiFetch: ApiFetch, sessionId: string, body: unknown) =>
	Effect.flatMap(
		sendRequest(apiFetch, {
			method: "POST",
			path: `/v1/sessions/${sessionId}/import-history`,
			headers: AUTH_HEADERS,
			body,
		}),
		(response) =>
			Effect.promise(async () => ({
				status: response.status,
				body: (await response.json()) as { readonly imported?: number; readonly cursor?: string },
			})),
	)

const messageEvents = (apiFetch: ApiFetch, sessionId: string) =>
	Effect.flatMap(
		sendRequest(apiFetch, {
			method: "GET",
			path: `/v1/sessions/${sessionId}/events?limit=100`,
			headers: AUTH_HEADERS,
		}),
		(response) =>
			Effect.promise(async () => {
				const page = (await response.json()) as {
					readonly data: ReadonlyArray<{
						readonly type: string
						readonly imported?: true
						readonly created_at: string
						readonly content?: ReadonlyArray<{ readonly text?: string }>
					}>
				}
				return page.data.filter(({ type }) => type === "user.message" || type === "agent.message")
			}),
	)

describe("Importing a conversation into a session", () => {
	it("writes the messages as imported events, continues from them on the first turn, and takes each call once", async () => {
		const seen: Array<ReadonlyArray<string>> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			seen.push(textsOf(context))
			return makeAssistantReply(model, null, `Reply to ${extractLastUserText(context)}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const first = {
						append: false,
						summary: "Ada is planning a trip to Lisbon.",
						messages: [
							say("user", "My name is Ada.", "2026-01-02T03:04:05.000Z"),
							say("assistant", "Hello Ada."),
							say("user", "I like tea."),
						],
					}
					expect(yield* importHistory(apiFetch, session.id, first)).toEqual({
						status: 200,
						body: {
							type: "session_history_import",
							session_id: session.id,
							imported: 3,
							cursor: "3",
						},
					})
					// A retried call answers as it did and imports nothing twice.
					expect((yield* importHistory(apiFetch, session.id, first)).body.imported).toBe(3)
					expect(
						(yield* importHistory(apiFetch, session.id, {
							...first,
							messages: [say("user", "Someone else.")],
						})).status,
					).toBe(409)
					expect(
						(yield* importHistory(apiFetch, session.id, {
							append: true,
							messages: [say("assistant", "Tea it is.")],
						})).status,
					).toBe(400)

					const second = { append: true, cursor: "3", messages: [say("assistant", "Tea it is.")] }
					expect((yield* importHistory(apiFetch, session.id, second)).body).toMatchObject({
						imported: 4,
						cursor: "4",
					})
					expect((yield* importHistory(apiFetch, session.id, second)).body.imported).toBe(4)
					expect(
						(yield* importHistory(apiFetch, session.id, {
							append: true,
							cursor: "2",
							messages: [say("user", "Out of order.")],
						})).status,
					).toBe(409)

					const imported = yield* messageEvents(apiFetch, session.id)
					expect(imported.map(({ type, imported: mark }) => [type, mark])).toEqual([
						["user.message", true],
						["agent.message", true],
						["user.message", true],
						["agent.message", true],
					])
					expect(imported[0]?.created_at).toBe("2026-01-02T03:04:05.000Z")

					const sent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "What do I drink?" }] },
							],
						},
					})
					expect(sent.status).toBe(200)
					yield* waitForSession(
						apiFetch,
						session.id,
						(view) => view.status === "idle" && view.turn === 1,
					)
					const context = seen.at(-1) ?? []
					expect(context).toEqual(
						expect.arrayContaining([
							"Ada is planning a trip to Lisbon.",
							"My name is Ada.",
							"Hello Ada.",
							"I like tea.",
							"Tea it is.",
							"What do I drink?",
						]),
					)
					expect(
						(yield* importHistory(apiFetch, session.id, {
							append: true,
							cursor: "4",
							messages: [say("user", "Too late.")],
						})).status,
					).toBe(409)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("refuses an imported text a sent message may not have, and a time earlier than the message before it", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const empty = yield* createIdleSession(apiFetch)
					expect(
						(yield* importHistory(apiFetch, empty.id, {
							append: false,
							messages: [say("user", "")],
						})).status,
					).toBe(400)
					expect(
						(yield* importHistory(apiFetch, empty.id, {
							append: false,
							messages: [say("user", "x".repeat(20_000))],
						})).status,
					).toBe(400)

					const backwards = yield* createIdleSession(apiFetch)
					const within = yield* importHistory(apiFetch, backwards.id, {
						append: false,
						messages: [
							say("user", "first", "2026-12-01T10:00:00Z"),
							say("assistant", "second", "2026-11-01T00:00:00Z"),
						],
					})
					expect(within.status).toBe(400)
					expect(JSON.stringify(within.body)).toContain(
						"messages[1].at is earlier than the message before it.",
					)
					const started = yield* importHistory(apiFetch, backwards.id, {
						append: false,
						messages: [
							say("user", "first", "2026-12-01T10:00:00Z"),
							say("assistant", "second", "2026-12-01T10:00:05Z"),
						],
					})
					expect(started.status).toBe(200)
					const across = yield* importHistory(apiFetch, backwards.id, {
						append: true,
						cursor: started.body.cursor,
						messages: [say("user", "third", "2026-11-01T00:00:00Z")],
					})
					expect(across.status).toBe(400)
					expect(JSON.stringify(across.body)).toContain(
						"messages[0].at is earlier than the message before it.",
					)
					expect(
						(yield* importHistory(apiFetch, backwards.id, {
							append: true,
							cursor: started.body.cursor,
							messages: [say("user", "third", "2026-12-01T10:00:05Z")],
						})).status,
					).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("imports 5,000 messages in five calls", { timeout: 60_000 }, async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					let cursor: string | undefined
					for (let call = 0; call < 5; call += 1) {
						const messages = Array.from({ length: 1000 }, (_, index) => {
							const n = call * 1000 + index
							return say(n % 2 === 0 ? "user" : "assistant", `message ${n}`)
						})
						const answer = yield* importHistory(apiFetch, session.id, {
							append: cursor !== undefined,
							...(cursor === undefined ? {} : { cursor }),
							messages,
						})
						expect(answer.status).toBe(200)
						cursor = answer.body.cursor
					}
					expect(cursor).toBe("5000")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
