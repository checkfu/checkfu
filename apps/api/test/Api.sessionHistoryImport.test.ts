import type { TranscriptContext } from "@earendil-works/pi-ai"
import { extractLastUserText } from "@checkfu/pi/testing/pi"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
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
	it("matches the model context to the imported fork cutoff", async () => {
		const seen: Array<ReadonlyArray<string>> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			seen.push(textsOf(context))
			return makeAssistantReply(model, null, "ok", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const { id } = yield* createIdleSession(fetch)
					const texts = ["first question", "first reply", "second question", "second reply"]
					const messages = texts.map((text, i) => say(i % 2 === 0 ? "user" : "assistant", text))
					expect(
						(yield* importHistory(fetch, id, {
							append: false,
							summary: "prior notes",
							messages: messages.slice(0, 3),
						})).status,
					).toBe(200)
					expect(
						(yield* importHistory(fetch, id, {
							append: true,
							cursor: "3",
							messages: messages.slice(3),
						})).status,
					).toBe(200)
					const fork = (source: string, at_seq?: number) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path: `/v1/sessions/${source}/fork`,
								headers: AUTH_HEADERS,
								body: { at_seq },
							})
							expect(response.status).toBe(201)
							const child = (yield* Effect.promise(() => response.json())) as { id: string }
							return child.id
						})
					const run = (child: string) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path: `/v1/sessions/${child}/runs`,
								headers: AUTH_HEADERS,
								body: { prompt: "What was said?", wait: true, timeout_ms: 10_000 },
							})
							expect(response.ok).toBe(true)
							return seen.at(-1)
						})
					const full = yield* fork(id, 4)
					const label = "Summarize the conversation before the messages that follow."
					const other = yield* createIdleSession(fetch)
					const first = [
						say("user", label),
						say("assistant", "(No reply.)"),
						say("user", "A".repeat(16_384)),
					]
					expect(
						(yield* importHistory(fetch, other.id, { append: false, messages: first })).status,
					).toBe(200)
					const rest = [
						say("user", "latest request"),
						say("assistant", "B".repeat(16_384)),
						say("assistant", "latest answer"),
					]
					expect(
						(yield* importHistory(fetch, other.id, { append: true, cursor: "3", messages: rest }))
							.status,
					).toBe(200)
					const restored = yield* run(other.id)
					expect(restored).toContain(label)
					expect(restored).toContain("latest request")
					expect(restored).toContain("latest answer")
					yield* run(id)
					const later = yield* fork(id)

					for (const [source, end] of [
						[id, 4],
						[id, 2],
						[full, 1],
						[later, 2],
						[id, 0],
					] as const) {
						const child = source === id && end === 4 ? full : yield* fork(source, end)
						const events = yield* messageEvents(fetch, child)
						expect(events.map((event) => event.content?.[0]?.text)).toEqual(texts.slice(0, end))
						const sent = yield* run(child)
						expect(sent).toContain("What was said?")
						expect(sent?.filter((text) => texts.includes(text))).toEqual(texts.slice(0, end))
						expect(sent?.includes("prior notes")).toBe(end > 0)
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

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

	const exchanges = (count: number, letter: string, length: number) =>
		Array.from({ length: count }, (_, index) => [
			say("user", `Question ${index + 1}. `.padEnd(length / 2, letter)),
			say("assistant", letter.repeat(length / 2)),
		]).flat()

	it("continues from the newest 80,000 bytes of a long import, however many messages they are", async () => {
		const seen: Array<ReadonlyArray<string>> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			seen.push(textsOf(context))
			return makeAssistantReply(model, null, "ok", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					for (const [letter, summary, kept] of [
						["x", undefined, 39],
						["x", "s".repeat(9900), 34],
						// Three bytes a character: here the newest 32,768 characters are more.
						["\u6f22", undefined, 16],
					] as const) {
						const session = yield* createIdleSession(apiFetch)
						const imported = yield* importHistory(apiFetch, session.id, {
							append: false,
							...(summary === undefined ? {} : { summary }),
							messages: exchanges(60, letter, 2000),
						})
						expect(imported.status).toBe(200)
						const run = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/runs`,
							headers: AUTH_HEADERS,
							body: { prompt: "Go on.", wait: true },
						})
						expect(yield* Effect.promise(() => run.json())).toMatchObject({ status: "completed" })
						const questions = (seen.at(-1) ?? []).flatMap(
							(text) => /^Question (\d+)\./.exec(text)?.[1] ?? [],
						)
						expect(questions).toEqual(
							Array.from({ length: kept }, (_, index) => String(60 - kept + index + 1)),
						)
						if (summary !== undefined) {
							expect(seen.at(-1)).toContain(summary)
						}
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("summarizes a long import by itself when it nears the smallest window a model may have", async () => {
		const requests: Array<{ readonly tokens: number; readonly summary: boolean }> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				expect(model.contextWindow).toBe(65_536)
				const text = textsOf(context).join("")
				const summary = text.includes("You summarize prior conversation history")
				const tokens = Math.ceil(text.length / 2)
				requests.push({ tokens, summary })
				return makeAssistantReply(model, null, summary ? "What came before." : "ok", tokens, 1)
			},
			{ env: { CHECKFU_API_KEY: TEST_API_KEY, OPENROUTER_API_KEY: "sk-or-test" } },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch, undefined, {
						model: "openrouter/z-ai/glm-4.5v",
					})
					const imported = yield* importHistory(apiFetch, session.id, {
						append: false,
						messages: exchanges(60, "x", 2000),
					})
					expect(imported.status).toBe(200)
					for (let turn = 1; turn <= 5; turn += 1) {
						const run = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/runs`,
							headers: AUTH_HEADERS,
							body: { prompt: "p".repeat(12_000), wait: true },
						})
						expect(yield* Effect.promise(() => run.json())).toMatchObject({ status: "completed" })
					}
					expect(requests[0]?.summary).toBe(false)
					expect(requests.some(({ summary }) => summary)).toBe(true)
					expect(Math.max(...requests.map(({ tokens }) => tokens))).toBeLessThan(65_536)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it(
		"imports 5,000 short messages in five calls and continues from 4,102 of them",
		{ timeout: 60_000 },
		async () => {
			let read = 0
			const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
				read = textsOf(context).filter((text) => text === "hi" || text === "yo").length
				return makeAssistantReply(model, null, "ok", 1, 1)
			})
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const session = yield* createIdleSession(apiFetch)
						let cursor: string | undefined
						for (let call = 0; call < 5; call += 1) {
							const messages = Array.from({ length: 1000 }, (_, index) => {
								return index % 2 === 0 ? say("user", "hi") : say("assistant", "yo")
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
						const run = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/runs`,
							headers: AUTH_HEADERS,
							body: { prompt: "Go on.", wait: true },
						})
						expect(yield* Effect.promise(() => run.json())).toMatchObject({ status: "completed" })
						expect(read).toBe(4102)
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)
})
