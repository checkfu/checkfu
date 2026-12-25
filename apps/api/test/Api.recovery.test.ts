import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session"
import type { TranscriptContext } from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { makeApiHandler } from "../src/Http/Router.ts"
import { conversationName } from "@checkfu/pi/session-protocol"
import { HarnessTurnDeadlineMargin, HarnessTurnTimeout } from "../src/Harness/SessionHarness.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

const textOf = (message: TranscriptContext["messages"][number]) =>
	typeof message.content === "string"
		? message.content
		: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")

const conversationOf = (context: TranscriptContext) =>
	context.messages
		.filter((message) => message.role === "user" || message.role === "assistant")
		.map(textOf)

describe("one Pi conversation per session", () => {
	it.live("keeps every turn of a session in one conversation that Pi remembers", () => {
		const contexts: Array<ReadonlyArray<string>> = []
		const { layer, conversations } = makePiDurableTestLayer(async (model, context) => {
			contexts.push(conversationOf(context))
			return makeAssistantReply(model, null, `Echo: ${extractLastUserText(context)}`, 1, 1)
		})

		return Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const session = yield* createIdleSession(apiFetch)
			yield* sendAndSettle(apiFetch, session.id, ["one"], 1)
			yield* sendAndSettle(apiFetch, session.id, ["two"], 2)
			expect(conversations).toEqual([session.id, session.id])
			expect(contexts.at(-1)).toEqual(["one", "Echo: one", "two"])
		}).pipe(Effect.scoped, Effect.provide(layer))
	})

	it.live("starts an empty conversation when the session object has lost its storage", () => {
		const contexts: Array<ReadonlyArray<string>> = []
		const { layer, forgetPiState } = makePiDurableTestLayer(async (model, context) => {
			contexts.push(conversationOf(context))
			return makeAssistantReply(model, null, `Echo: ${extractLastUserText(context)}`, 1, 1)
		})

		return Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const session = yield* createIdleSession(apiFetch)
			yield* sendAndSettle(apiFetch, session.id, ["one"], 1)
			yield* Effect.promise(() => forgetPiState(conversationName(session.id)))
			yield* sendAndSettle(apiFetch, session.id, ["two"], 2)
			expect(contexts.at(-1)).toEqual(["two"])
		}).pipe(Effect.scoped, Effect.provide(layer))
	})

	it.live("keeps the model's whole reply in its context when the published reply is cut", () => {
		const prefix = "p".repeat(MAX_MESSAGE_TEXT_LENGTH)
		const history: Array<string> = []
		const { layer } = makePiDurableTestLayer(async (model, context) => {
			for (const message of context.messages) {
				if (message.role === "assistant") {
					history.push(textOf(message))
				}
			}
			const text = extractLastUserText(context) === "First" ? prefix + "unpublished suffix" : "Done"
			return makeAssistantReply(model, null, text, 5, 1)
		})

		return Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const session = yield* createIdleSession(apiFetch)
			yield* sendAndSettle(apiFetch, session.id, ["First"], 1)
			const listed = yield* sendRequest(apiFetch, {
				method: "GET",
				path: `/v1/sessions/${session.id}/events`,
				headers: AUTH_HEADERS,
			})
			expect(listed.status).toBe(200)
			const page = (yield* Effect.promise(() => listed.json())) as {
				readonly data: ReadonlyArray<{
					readonly type: string
					readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
					readonly truncated?: boolean
				}>
			}
			const published = page.data.find((event) => event.type === "agent.message")
			expect(published).toMatchObject({
				content: [{ type: "text", text: prefix }],
				truncated: true,
			})
			yield* sendAndSettle(apiFetch, session.id, ["Next"], 2)
			expect(history).toEqual([prefix + "unpublished suffix"])
		}).pipe(Effect.scoped, Effect.provide(layer))
	})

	it.live(
		"fails a turn whose harness is unreachable, then continues in the same conversation once it is back",
		() => {
			const contexts: Array<ReadonlyArray<string>> = []
			const { layer, unreachable, conversations } = makePiDurableTestLayer(
				async (model, context) => {
					contexts.push(conversationOf(context))
					return makeAssistantReply(model, null, `Echo: ${extractLastUserText(context)}`, 1, 1)
				},
			)

			return Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const session = yield* createIdleSession(apiFetch)
				yield* sendAndSettle(apiFetch, session.id, ["one"], 1)

				unreachable.add(conversationName(session.id))
				yield* sendAndSettle(apiFetch, session.id, ["two"], 2)
				const listed = yield* sendRequest(apiFetch, {
					method: "GET",
					path: `/v1/sessions/${session.id}/events?order=desc&limit=3`,
					headers: AUTH_HEADERS,
				})
				const tail = (
					(yield* Effect.promise(() => listed.json())) as {
						data: ReadonlyArray<{
							type: string
							error?: { type: string; retry_status: { type: string } }
						}>
					}
				).data
				expect(tail.map((event) => event.type)).toEqual([
					"session.status_idle",
					"session.error",
					"span.model_request_end",
				])
				expect(tail[1]?.error).toMatchObject({
					type: "harness_unavailable",
					retry_status: { type: "exhausted" },
				})

				unreachable.delete(conversationName(session.id))
				yield* sendAndSettle(apiFetch, session.id, ["three"], 3)
				expect(conversations).toEqual([session.id, session.id])
				expect(contexts.at(-1)).toEqual(["one", "Echo: one", "three"])
			}).pipe(Effect.scoped, Effect.provide(layer))
		},
	)

	it.live.each([
		{
			stop: "is ignored by the model",
			abortGrace: "300 millis",
			interruptTimeout: "10 seconds",
			reached: true,
		},
		{
			stop: "outlasts the interrupt limit",
			abortGrace: "1500 millis",
			interruptTimeout: "300 millis",
			reached: false,
		},
		{
			stop: "is still waiting when the turn's time limit passes",
			abortGrace: "2500 millis",
			interruptTimeout: "20 seconds",
			turnTimeout: "1500 millis",
			reached: false,
		},
	] as const)(
		"ends an interrupted turn whose stop $stop, and then runs the waiting message",
		({ abortGrace, interruptTimeout, reached, ...rest }) => {
			const logged: Array<string> = []
			const started = Latch.makeUnsafe(false)
			const { layer } = makePiDurableTestLayer(
				async (model, context) => {
					const text = extractLastUserText(context)
					if (text === "long") {
						started.openUnsafe()
						await new Promise<never>(() => {})
					}
					return makeAssistantReply(model, null, `Echo: ${text}`, 1, 1)
				},
				{ abortGrace, interruptTimeout },
			)
			return Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const session = yield* createIdleSession(apiFetch)
				const send = (event: { readonly type: string; readonly content?: unknown }) =>
					sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [event] },
					})
				yield* send({ type: "user.message", content: [{ type: "text", text: "long" }] })
				yield* started.await
				expect((yield* send({ type: "user.interrupt" })).status).toBe(200)
				yield* send({ type: "user.message", content: [{ type: "text", text: "next" }] })
				yield* waitForSession(
					apiFetch,
					session.id,
					(current) => current.status === "idle" && current.turn === 2,
					"the waiting message did not run",
				)
				const runs = yield* sendRequest(apiFetch, {
					method: "GET",
					path: `/v1/sessions/${session.id}/runs`,
					headers: AUTH_HEADERS,
				})
				expect(yield* Effect.promise(() => runs.json())).toMatchObject({
					data: [
						{ turn: 1, status: "stopped", stop_reason: { type: "end_turn" }, error: null },
						{ turn: 2, status: "completed", text: "Echo: next" },
					],
				})
				expect(logged.some((line) => line.includes("could not be reached"))).toBe(!reached)
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.mergeAll(
						Layer.succeed(HarnessTurnTimeout, "turnTimeout" in rest ? rest.turnTimeout : "1 hour"),
						Layer.succeed(HarnessTurnDeadlineMargin, "100 millis"),
						Logger.layer([
							Logger.make(({ message }) => {
								logged.push(JSON.stringify(message))
							}),
						]),
					).pipe(Layer.provideMerge(layer)),
				),
			)
		},
	)

	it.live(
		"stops a turn its interrupt never reached before running the next one in the same conversation",
		() => {
			const gate = Latch.makeUnsafe(false)
			const started = Latch.makeUnsafe(false)
			const { layer, unreachable, conversations, resets } = makePiDurableTestLayer(
				async (model, context) => {
					const text = extractLastUserText(context)
					if (text === "long") {
						started.openUnsafe()
						await Effect.runPromise(gate.await)
					}
					return makeAssistantReply(model, null, `Echo: ${text}`, 1, 1)
				},
				{ abortGrace: "30 millis" },
			)

			return Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const session = yield* createIdleSession(apiFetch)
				const post = (body: unknown) =>
					sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body,
					})
				yield* post({
					events: [{ type: "user.message", content: [{ type: "text", text: "long" }] }],
				})
				yield* started.await
				unreachable.add(conversationName(session.id))
				expect((yield* post({ events: [{ type: "user.interrupt" }] })).status).toBe(200)
				yield* waitForSession(
					apiFetch,
					session.id,
					(current) => current.status === "idle",
					"interrupted session did not settle idle",
				)

				unreachable.delete(conversationName(session.id))
				yield* sendAndSettle(apiFetch, session.id, ["next"], 2)
				expect(resets.length).toBeGreaterThan(0)
				expect(new Set(resets)).toEqual(new Set([conversationName(session.id)]))
				const listed = yield* sendRequest(apiFetch, {
					method: "GET",
					path: `/v1/sessions/${session.id}/events`,
					headers: AUTH_HEADERS,
				})
				const events = (
					(yield* Effect.promise(() => listed.json())) as {
						data: ReadonlyArray<{ type: string; error?: { type: string } }>
					}
				).data
				expect(events.map((event) => event.type)).toEqual([
					"user.message",
					"session.status_running",
					"span.model_request_start",
					"user.interrupt",
					"span.model_request_end",
					"session.status_idle",
					"user.message",
					"session.status_running",
					"span.model_request_start",
					"agent.message",
					"span.model_request_end",
					"session.status_idle",
				])
				expect(conversations.at(-1)).toBe(conversationName(session.id))
			}).pipe(Effect.ensuring(gate.open), Effect.scoped, Effect.provide(layer))
		},
	)

	it.live(
		"abandons a turn the harness never settles, then continues in the same conversation",
		() => {
			const gate = Latch.makeUnsafe(false)
			const started = Latch.makeUnsafe(false)
			const { layer, conversations, resets } = makePiDurableTestLayer(
				async (model, context) => {
					const text = extractLastUserText(context)
					if (text === "stuck") {
						started.openUnsafe()
						await Effect.runPromise(gate.await)
					}
					return makeAssistantReply(model, null, `Echo: ${text}`, 1, 1)
				},
				{ abortGrace: "30 millis" },
			)

			return Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const session = yield* createIdleSession(apiFetch)
				const sent = yield* sendRequest(apiFetch, {
					method: "POST",
					path: `/v1/sessions/${session.id}/events`,
					headers: AUTH_HEADERS,
					body: {
						events: [{ type: "user.message", content: [{ type: "text", text: "stuck" }] }],
					},
				})
				expect(sent.status).toBe(200)
				yield* started.await
				yield* waitForSession(
					apiFetch,
					session.id,
					(current) => current.status === "idle" && current.turn === 1,
					"stuck turn was not abandoned",
				)

				const listEvents = () =>
					Effect.gen(function* () {
						const listed = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
						})
						expect(listed.status).toBe(200)
						return (
							(yield* Effect.promise(() => listed.json())) as {
								data: ReadonlyArray<{
									type: string
									content?: ReadonlyArray<{ type: string; text?: string }>
									error?: { type: string; retry_status: { type: string } }
									stop_reason?: { type: string }
								}>
							}
						).data
					})

				const turn1Events = yield* listEvents()
				expect(turn1Events.map((event) => event.type)).toEqual([
					"user.message",
					"session.status_running",
					"span.model_request_start",
					"span.model_request_end",
					"session.error",
					"session.status_idle",
				])
				expect(turn1Events[4]?.error).toMatchObject({
					type: "harness_unavailable",
					retry_status: { type: "exhausted" },
				})
				expect(turn1Events[5]?.stop_reason).toEqual({ type: "retries_exhausted" })

				yield* sendAndSettle(apiFetch, session.id, ["next"], 2)
				expect(conversations.at(-1)).toBe(conversationName(session.id))
				expect(resets.length).toBeGreaterThan(0)
				expect(new Set(resets)).toEqual(new Set([conversationName(session.id)]))

				const turn2Events = (yield* listEvents()).slice(turn1Events.length)
				expect(turn2Events.map((event) => event.type)).toEqual([
					"user.message",
					"session.status_running",
					"span.model_request_start",
					"agent.message",
					"span.model_request_end",
					"session.status_idle",
				])
				expect(turn2Events[3]?.content).toEqual([{ type: "text", text: "Echo: next" }])
				expect(turn2Events[5]?.stop_reason).toEqual({ type: "end_turn" })
			}).pipe(
				Effect.ensuring(gate.open),
				Effect.scoped,
				Effect.provide(
					Layer.succeed(HarnessTurnTimeout, "250 millis").pipe(Layer.provideMerge(layer)),
				),
			)
		},
	)

	it.live("gives a turn the pinned agent version's time limit in place of the deployment's", () => {
		const { layer } = makePiDurableTestLayer(
			async (model, context) => {
				await Effect.runPromise(Effect.sleep("1500 millis"))
				return makeAssistantReply(model, null, `Echo: ${extractLastUserText(context)}`, 1, 1)
			},
			{ abortGrace: "30 millis" },
		)
		return Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const call = (method: string, path: string, body?: unknown) =>
				Effect.flatMap(
					sendRequest(apiFetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					}),
					(response) =>
						Effect.promise(async () => ({
							status: response.status,
							body: (await response.json()) as {
								readonly id: string
								readonly version?: number
								readonly turn_timeout_seconds?: number
								readonly data?: ReadonlyArray<{
									readonly type: string
									readonly stop_reason?: { readonly type: string }
								}>
							},
						})),
				)
			const environment = yield* call("POST", "/v1/environments", { name: "Env" })
			const stopReasonOf = (agentId: string, version?: number) =>
				Effect.gen(function* () {
					const session = yield* call("POST", "/v1/sessions", {
						agent: version === undefined ? agentId : { type: "agent", id: agentId, version },
						environment_id: environment.body.id,
					})
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.body.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.message", content: [{ type: "text", text: "slow" }] }] },
					})
					yield* waitForSession(
						apiFetch,
						session.body.id,
						(current) => current.status === "idle" && current.turn === 1,
						"the slow turn did not settle",
					)
					const events = yield* call("GET", `/v1/sessions/${session.body.id}/events`)
					return events.body.data?.findLast((event) => event.type === "session.status_idle")
						?.stop_reason?.type
				})

			const patient = yield* call("POST", "/v1/agents", {
				name: "Patient",
				model: "gpt-4o-mini",
				turn_timeout_seconds: 30,
			})
			expect(patient.status).toBe(201)
			expect(patient.body.turn_timeout_seconds).toBe(30)
			expect(yield* stopReasonOf(patient.body.id)).toBe("end_turn")

			// Without its own limit, the same slow turn meets the deployment's limit.
			const cleared = yield* call("POST", `/v1/agents/${patient.body.id}`, {
				turn_timeout_seconds: null,
			})
			expect(cleared.body.version).toBe(2)
			expect(cleared.body.turn_timeout_seconds).toBeUndefined()
			expect(yield* stopReasonOf(patient.body.id)).toBe("retries_exhausted")
			// A session pinned to version 1 keeps that version's limit.
			expect(yield* stopReasonOf(patient.body.id, 1)).toBe("end_turn")
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Layer.succeed(HarnessTurnTimeout, "300 millis").pipe(Layer.provideMerge(layer)),
			),
		)
	})

	it.live("stops a turn at the agent's own limit, not the deadline margin before it", () => {
		const { layer } = makePiDurableTestLayer(
			async (model, context) => {
				await Effect.runPromise(Effect.sleep("1 second"))
				return makeAssistantReply(model, null, `Echo: ${extractLastUserText(context)}`, 1, 1)
			},
			{ abortGrace: "30 millis" },
		)
		return Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const create = (path: string, body: unknown) =>
				Effect.flatMap(
					sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
					(response) =>
						Effect.promise(async () => (await response.json()) as { readonly id: string }),
				)
			const environment = yield* create("/v1/environments", { name: "Env" })
			const agent = yield* create("/v1/agents", {
				name: "Thirty seconds",
				model: "gpt-4o-mini",
				turn_timeout_seconds: 30,
			})
			const session = yield* create("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			yield* sendAndSettle(apiFetch, session.id, ["slow"], 1)
			const listed = yield* sendRequest(apiFetch, {
				method: "GET",
				path: `/v1/sessions/${session.id}/events`,
				headers: AUTH_HEADERS,
			})
			const { data } = (yield* Effect.promise(() => listed.json())) as {
				readonly data: ReadonlyArray<{ readonly type: string }>
			}
			expect(data.findLast((event) => event.type === "session.status_idle")).toMatchObject({
				stop_reason: { type: "end_turn" },
			})
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Layer.succeed(HarnessTurnDeadlineMargin, "29900 millis").pipe(Layer.provideMerge(layer)),
			),
		)
	})
})
