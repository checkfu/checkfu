import { sessionRunId } from "@checkfu/domain/Session"
import { MAX_PENDING_USER_MESSAGES, MAX_SCHEDULED_USER_MESSAGES } from "@checkfu/sdk/Limits"
import { extractLastUserText } from "@checkfu/pi/testing/pi"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import { expect, it, vi } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { orDieObjectUpdating } from "../src/Placement.ts"
import { makeSessionEventBusRemote } from "../src/Session/SessionEventBus.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	sendRequest,
	waitForSession,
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
					// A deployed stream reads the session object's own events, not this process's bus.
					const followed = yield* makeSessionEventBusRemote(world.sessionClient.service).open(
						session.id,
					)
					const objectMark = yield* followed.stream.pipe(
						Stream.filter((row) => row.type === "user.message_cancelled"),
						Stream.runHead,
						Effect.forkChild,
					)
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
					const fromObject = yield* Fiber.join(objectMark).pipe(Effect.timeout("5 seconds"))
					expect(Option.getOrUndefined(fromObject)?.eventId).toBe(`${taken}_cancelled`)
					yield* followed.close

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

					expect((yield* send("another")).status).toBe(200)
					const waiting = yield* json<{ readonly data: ReadonlyArray<{ readonly turn: number }> }>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/inputs`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(waiting.data.map(({ turn }) => turn)).toEqual([3])
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			resume.resolve()
			await world.closeAll()
		}
	},
)

it(
	"hands a queued message to its sender's running turn, whose next model call reads it, and leaves the others queued",
	{ timeout: 60_000 },
	async () => {
		const entered = Promise.withResolvers<void>()
		const resume = Promise.withResolvers<void>()
		const asked: Array<ReadonlyArray<string>> = []
		const world = makePiDurableTestLayer(
			async (model, context) => {
				asked.push(
					context.messages.flatMap((message) =>
						message.role !== "user"
							? []
							: typeof message.content === "string"
								? [message.content]
								: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
					),
				)
				const reply = makeAssistantReply(model, null, `Answer ${asked.length}`, 1, 1)
				if (asked.length > 1) {
					return reply
				}
				entered.resolve()
				await resume.promise
				return {
					...reply,
					stopReason: "toolUse" as const,
					content: [{ type: "toolCall" as const, id: "call_1", name: "look", arguments: {} }],
				}
			},
			{ steer: "pi" },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					const send = (text: string, actor: string) =>
						Effect.gen(function* () {
							const sent = yield* sendRequest(fetch, {
								method: "POST",
								path: `/v1/sessions/${session.id}/events`,
								headers: AUTH_HEADERS,
								body: {
									events: [{ type: "user.message", content: [{ type: "text", text }], actor }],
								},
							})
							expect(sent.status).toBe(200)
							const receipt = yield* json<{
								readonly data: ReadonlyArray<{ readonly id: string }>
							}>(sent)
							return receipt.data[0]?.id ?? ""
						})
					const steer = (id: string) =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/inputs/${id}/steer`,
							headers: AUTH_HEADERS,
						})
					const waiting = () =>
						Effect.flatMap(
							sendRequest(fetch, {
								method: "GET",
								path: `/v1/sessions/${session.id}/inputs`,
								headers: AUTH_HEADERS,
							}),
							(response) =>
								json<{
									readonly data: ReadonlyArray<{
										readonly id: string
										readonly turn: number | null
									}>
								}>(response),
						)

					yield* send("Plan the trip", "alice")
					yield* Effect.promise(() => entered.promise)
					const [first, second] = yield* Effect.all([
						sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events/stream`,
							headers: AUTH_HEADERS,
						}),
						sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events/stream`,
							headers: AUTH_HEADERS,
						}),
					])
					const train = yield* send("By train", "alice")
					expect((yield* waiting()).data).toMatchObject([{ id: train, turn: 2 }])
					const steered = yield* steer(train)
					expect(steered.status).toBe(200)
					expect(yield* json(steered)).toEqual({
						type: "session_input_steered",
						id: train,
						turn: 1,
					})
					expect((yield* steer(train)).status).toBe(404)
					expect((yield* waiting()).data).toEqual([])

					const bob = yield* send("What about me?", "bob")
					const later = yield* send("Pack light", "alice")
					const others = yield* steer(bob)
					expect(others.status).toBe(409)
					expect(JSON.stringify(yield* json(others))).toContain("another actor's")
					expect((yield* waiting()).data).toMatchObject([
						{ id: bob, turn: 3 },
						{ id: later, turn: 4 },
					])
					for (const stream of [first, second]) {
						const frames = yield* Effect.promise(() =>
							readSseUntil(stream, (event) => event.type === "user.message_steered"),
						)
						expect(frames.at(-1)?.data).toMatchObject({
							type: "user.message_steered",
							steered_event_id: train,
							turn: 1,
						})
					}

					resume.resolve()
					yield* waitForSession(
						fetch,
						session.id,
						({ status, turn }) => status === "idle" && turn === 4,
					)
					expect(asked[1]).toEqual(["Plan the trip", "By train"])
					expect(asked.map((texts) => texts.at(-1))).toEqual([
						"Plan the trip",
						"By train",
						"What about me?",
						"Pack light",
					])
					const events = yield* json<{
						readonly data: ReadonlyArray<{ readonly id: string; readonly actor?: string }>
					}>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events?limit=100`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(events.data.find((event) => event.id === train)?.actor).toBe("alice")
					const runs = yield* json<{ readonly data: ReadonlyArray<{ readonly turn: number }> }>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/runs`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(runs.data.map((run) => run.turn)).toEqual([1, 3, 4])
					const left = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/runs/${sessionRunId(session.id, 2)}`,
						headers: AUTH_HEADERS,
					})
					expect(left.status).toBe(200)
					expect(yield* json(left)).toMatchObject({
						id: sessionRunId(session.id, 1),
						turn: 1,
						text: "Answer 2",
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			resume.resolve()
			await world.closeAll()
		}
	},
)

it(
	"tells an open stream which turn a handed-over message waits for when its turn ends without an answer",
	{ timeout: 60_000 },
	async () => {
		const entered = Promise.withResolvers<void>()
		let calls = 0
		const world = makePiDurableTestLayer(
			async (model, _context, signal) => {
				calls += 1
				if (calls > 1) {
					return makeAssistantReply(model, null, "Answer", 1, 1)
				}
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
					entered.resolve()
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
			},
			{ steer: "pi" },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const post = (
						path: string,
						body?: {
							readonly events: ReadonlyArray<{
								readonly type: string
								readonly content?: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
							}>
						},
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path: `/v1/sessions/${session.id}${path}`,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							expect(response.status).toBe(200)
							return yield* Effect.promise(
								() =>
									response.json() as Promise<{
										readonly data: ReadonlyArray<{ readonly id: string }>
									}>,
							)
						})
					const say = (text: string) =>
						post("/events", {
							events: [{ type: "user.message", content: [{ type: "text", text }] }],
						})
					yield* say("Plan the trip")
					yield* Effect.promise(() => entered.promise)
					const stream = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const id = (yield* say("By train")).data[0]?.id ?? ""
					yield* post(`/inputs/${id}/steer`)
					yield* post("/events", { events: [{ type: "user.interrupt" }] })
					const frames = yield* Effect.promise(() =>
						readSseUntil(stream, (event) => event.type === "session.status_idle"),
					)
					expect(frames.map(({ data }) => data)).toContainEqual(
						expect.objectContaining({
							type: "user.message_requeued",
							requeued_event_id: id,
							turn: 3,
						}),
					)
					yield* waitForSession(
						fetch,
						session.id,
						({ status, turn }) => status === "idle" && turn === 3,
					)
					expect(calls).toBe(2)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it(
	"puts a handed-over message back into its sender's next turn, ahead of another person's, under that run's schema",
	{ timeout: 60_000 },
	async () => {
		const entered = Promise.withResolvers<void>()
		const heard: Array<string> = []
		const world = makePiDurableTestLayer(
			async (model, context, signal) => {
				heard.push(extractLastUserText(context))
				if (heard.length > 1) {
					return makeAssistantReply(model, null, '{"ok":true}', 1, 1)
				}
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
					entered.resolve()
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
			},
			{ steer: "pi" },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const read = <A>(path: string) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method: "GET",
								path: `/v1/sessions/${session.id}${path}`,
								headers: AUTH_HEADERS,
							}),
							(response) => Effect.promise(() => response.json() as Promise<A>),
						)
					const run = (body: {
						readonly prompt: string
						readonly actor: string
						readonly output_schema?: { readonly type: string }
					}) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path: `/v1/sessions/${session.id}/runs`,
								headers: AUTH_HEADERS,
								body,
							})
							expect(response.status).toBe(201)
						})
					yield* run({ prompt: "Hold", actor: "alice" })
					yield* Effect.promise(() => entered.promise)
					yield* run({ prompt: "Checked", actor: "alice", output_schema: { type: "object" } })
					yield* run({ prompt: "Bob's", actor: "bob" })
					yield* run({ prompt: "Also this", actor: "alice" })
					const waiting = yield* read<{
						readonly data: ReadonlyArray<{ readonly id: string; readonly turn: number }>
					}>("/inputs")
					expect(waiting.data.map(({ turn }) => turn)).toEqual([2, 3, 4])
					const steered = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/inputs/${waiting.data[2]?.id ?? ""}/steer`,
						headers: AUTH_HEADERS,
					})
					expect(steered.status).toBe(200)
					const interrupted = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: { events: [{ type: "user.interrupt" }] },
					})
					expect(interrupted.status).toBe(200)
					yield* waitForSession(
						fetch,
						session.id,
						({ status, turn }) => status === "idle" && turn === 3,
					)
					expect(heard).toEqual([
						"Hold",
						expect.stringMatching(
							/^Also this\nChecked\n\nEnd with a final reply that is only a JSON value/,
						),
						"Bob's",
					])
					expect(yield* read(`/runs/${sessionRunId(session.id, 2)}`)).toMatchObject({
						status: "completed",
						output: { ok: true },
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it(
	"keeps a queued message in its own turn when no turn can read it, or when its run needs a turn of its own",
	{ timeout: 30_000 },
	async () => {
		const entered = Promise.withResolvers<void>()
		const resume = Promise.withResolvers<void>()
		const world = makePiDurableTestLayer(async (model, context) => {
			if (extractLastUserText(context) === "Hold") {
				entered.resolve()
				await resume.promise
			}
			return makeAssistantReply(model, null, '{"ok":true}', 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const run = (body: {
						readonly prompt: string
						readonly actor?: string
						readonly output_schema?: { readonly type: string }
					}) =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/runs`,
							headers: AUTH_HEADERS,
							body,
						})
					expect((yield* run({ prompt: "Hold" })).status).toBe(201)
					yield* Effect.promise(() => entered.promise)
					expect((yield* run({ prompt: "Plain" })).status).toBe(201)
					expect((yield* run({ prompt: "Alice's", actor: "alice" })).status).toBe(201)
					const checked = { prompt: "Checked", output_schema: { type: "object" } }
					expect((yield* run(checked)).status).toBe(201)
					const listed = yield* Effect.flatMap(
						sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/inputs`,
							headers: AUTH_HEADERS,
						}),
						(response) =>
							Effect.promise(
								() =>
									response.json() as Promise<{
										readonly data: ReadonlyArray<{ readonly id: string }>
									}>,
							),
					)
					const steer = (id: string | undefined) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path: `/v1/sessions/${session.id}/inputs/${id ?? ""}/steer`,
								headers: AUTH_HEADERS,
							})
							return [response.status, yield* Effect.promise(() => response.text())] as const
						})
					expect(yield* steer(listed.data[0]?.id)).toEqual([
						409,
						expect.stringContaining("no running turn can still read it"),
					])
					expect(yield* steer(listed.data[1]?.id)).toEqual([
						409,
						expect.stringContaining("another actor's"),
					])
					expect(yield* steer(listed.data[2]?.id)).toEqual([
						409,
						expect.stringContaining("a turn of its own"),
					])
					expect((yield* steer("sevt_missing"))[0]).toBe(404)
					resume.resolve()
					yield* waitForSession(
						fetch,
						session.id,
						({ status, turn }) => status === "idle" && turn === 4,
					)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			resume.resolve()
			await world.closeAll()
		}
	},
)

it("rejects impossible local dates and hours without shifting a valid offset across midnight", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2027-02-20T12:00:00Z") })
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const session = yield* createIdleSession(fetch)
				const schedule = (scheduled_for: string) =>
					sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Check in" }],
									scheduled_for,
								},
							],
						},
					})
				expect((yield* schedule("2027-02-28T23:30:00-04:00")).status).toBe(200)
				expect((yield* schedule("2027-03-01T00:30+04:00")).status).toBe(200)
				for (const invalid of ["2027-02-29T09:00:00Z", "2027-02-28T24:00:00Z"]) {
					expect((yield* schedule(invalid)).status).toBe(400)
				}
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		vi.useRealTimers()
		await world.closeAll()
	}
})

it.each(["key", "event id"])(
	"replays a scheduled receipt by %s after the scheduled time without accepting a new past message",
	async (identity) => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done", 1, 1),
		)
		try {
			const now = Date.parse("2027-02-20T12:00:00Z")
			vi.useFakeTimers({ toFake: ["Date"], now })
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const at = "2027-02-20T12:01:00Z"
					const post = (key: string, scheduled_for = at, text = "Stretch") =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers:
								identity === "key" ? { ...AUTH_HEADERS, "idempotency-key": key } : AUTH_HEADERS,
							body: {
								events: [
									{
										type: "user.message",
										...(identity === "event id" ? { id: key } : {}),
										content: [{ type: "text", text }],
										scheduled_for,
									},
								],
							},
						})
					const original = yield* post("reminder")
					expect(original.status).toBe(200)
					const receipt = yield* Effect.promise(() => original.json())
					vi.setSystemTime(now + 120_000)
					const replay = yield* post("reminder")
					expect(replay.status).toBe(200)
					expect(yield* Effect.promise(() => replay.json())).toEqual(receipt)
					expect((yield* post("reminder", at, "Changed")).status).toBe(409)
					expect((yield* post("another")).status).toBe(400)
					expect((yield* post("another", "2027-02-20T12:03:00Z")).status).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			vi.useRealTimers()
			await world.closeAll()
		}
	},
)

it(
	"holds a scheduled message without starting a turn, lists it with its time, cancels it, and refuses a time out of range or past the cap",
	{ timeout: 30_000 },
	async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const at = (ms: number) => new Date(Date.now() + ms).toISOString()
					const schedule = (text: string, scheduled_for: string) =>
						sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: [
									{ type: "user.message", content: [{ type: "text", text }], scheduled_for },
								],
							},
						})
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)

					const later = at(120_000)
					const sent = yield* schedule("Remind me to stretch.", later)
					expect(sent.status).toBe(200)
					const receipt = yield* json<{
						readonly data: ReadonlyArray<{
							readonly id: string
							readonly queued: boolean
							readonly scheduled_for: string | null
						}>
					}>(sent)
					const [held] = receipt.data
					// Its turn is known once it is sent: whatever runs before then takes the next turn.
					expect(held).toMatchObject({ queued: true, turn: null, scheduled_for: later })

					const view = yield* json<{ readonly status: string }>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(view.status).toBe("idle")
					const events = yield* json<{ readonly data: ReadonlyArray<{ readonly type: string }> }>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(events.data.filter((event) => event.type === "user.message")).toEqual([])

					const listed = yield* json<{
						readonly data: ReadonlyArray<{
							readonly id: string
							readonly scheduled_for: string | null
						}>
					}>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/inputs`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(listed.data).toEqual([
						expect.objectContaining({ id: held?.id, turn: null, scheduled_for: later }),
					])

					const cancelled = yield* sendRequest(fetch, {
						method: "DELETE",
						path: `/v1/sessions/${session.id}/inputs/${held?.id ?? ""}`,
						headers: AUTH_HEADERS,
					})
					expect(cancelled.status).toBe(200)
					const after = yield* json<{ readonly data: ReadonlyArray<unknown> }>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/inputs`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(after.data).toEqual([])

					for (const refused of [at(-1000), at(31 * 24 * 60 * 60 * 1000)]) {
						const response = yield* schedule("Too soon or too far.", refused)
						expect(response.status).toBe(400)
						expect(yield* json<object>(response)).toMatchObject({
							error: {
								message:
									"Expected a time in the future, at most 30 days ahead\n  at events[0].scheduled_for",
							},
						})
					}
					const filled = yield* Effect.forEach(
						Array.from({ length: MAX_SCHEDULED_USER_MESSAGES }, (_, index) => index),
						(index) => Effect.map(schedule(`later ${index}`, later), (response) => response.status),
					)
					expect(filled).toEqual(filled.map(() => 200))
					expect((yield* schedule("one too many", later)).status).toBe(429)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it(
	"lists a repeating message with its times and the next one, answers a resend the same, and ends it when it is cancelled or the session is archived",
	{ timeout: 30_000 },
	async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path: `/v1/sessions/${session.id}${path}`,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as {
									readonly data?: ReadonlyArray<{ readonly id: string }>
									readonly error?: { readonly message: string }
								},
							}
						})
					const repeat = { expression: "0 9 1 1 *", timezone: "UTC" }
					const send = (more: {
						readonly id?: string
						readonly repeat: typeof repeat
						readonly scheduled_for?: string
					}) =>
						call("POST", "/events", {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Plan the day." }],
									...more,
								},
							],
						})
					const inputs = Effect.map(call("GET", "/inputs"), ({ body }) => body.data)
					const newYear = expect.stringMatching(/^\d{4}-01-01T09:00:00\.000Z$/u)

					const sent = yield* send({ id: "daily", repeat })
					expect(sent).toMatchObject({
						status: 200,
						body: { data: [{ queued: true, turn: null, scheduled_for: newYear, repeat }] },
					})
					expect(yield* send({ id: "daily", repeat })).toEqual(sent)
					const id = sent.body.data?.[0]?.id ?? ""
					expect(yield* inputs).toEqual([
						expect.objectContaining({ id, turn: null, scheduled_for: newYear, repeat }),
					])

					for (const [more, message] of [
						[
							{ repeat, scheduled_for: "2099-01-01T00:00:00Z" },
							"events[0] sets both scheduled_for and repeat; send one of them.",
						],
						[
							{ repeat: { ...repeat, expression: "*/5 * * * *" } },
							'events[0].repeat: A repeating message is sent at most once per clock hour; "*/5 * * * *" matches more than one minute.',
						],
						[
							{ repeat: { ...repeat, timezone: "Mars/Olympus" } },
							"events[0].repeat: Mars/Olympus is not an IANA time zone name such as America/New_York.",
						],
					] as const) {
						const refused = yield* send(more)
						expect([refused.status, refused.body.error?.message]).toEqual([400, message])
					}

					expect((yield* call("DELETE", `/inputs/${id}`)).status).toBe(200)
					expect(yield* inputs).toEqual([])
					expect((yield* send({ repeat })).status).toBe(200)
					expect(yield* inputs).toHaveLength(1)
					expect((yield* call("POST", "/archive")).status).toBe(200)
					expect(yield* inputs).toEqual([])
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it(
	"refuses a create sent again while the queue is full, and starts one turn for it when there is room",
	{ timeout: 30_000 },
	async () => {
		const resume = Promise.withResolvers<void>()
		let cut = true
		const asked: Array<string | null> = []
		const world = makePiDurableTestLayer(
			async (model, context) => {
				asked.push(extractLastUserText(context))
				return makeAssistantReply(model, null, "Done", 1, 1)
			},
			{
				beforePrepare: () => Effect.promise(() => resume.promise),
				wrapSessionClient: (client) => ({
					forSession: (id) => {
						const session = client.forSession(id)
						return {
							...session,
							submitUserInput: (input) => {
								if (cut) {
									cut = false
									return Effect.die(new Error("The session object was cut off"))
								}
								return session.submitUserInput(input)
							},
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const request = <A>(method: string, path: string, body?: unknown, key?: string) =>
						sendRequest(fetch, {
							method,
							path,
							headers:
								key === undefined ? AUTH_HEADERS : { ...AUTH_HEADERS, "idempotency-key": key },
							...(body === undefined ? {} : { body }),
						}).pipe(
							Effect.flatMap((res) =>
								Effect.promise(async () => ({
									status: res.status,
									body: (await res.json()) as A,
								})),
							),
						)
					const message = (text: string) => ({
						type: "user.message",
						content: [{ type: "text", text }],
					})
					const agent = yield* request<{ readonly id: string }>("POST", "/v1/agents", {
						name: "Agent",
						model: "gpt-4o-mini",
					})
					const environment = yield* request<{ readonly id: string }>("POST", "/v1/environments", {
						name: "Env",
					})
					const create = request<{
						readonly id: string
						readonly error?: { readonly code: string }
					}>(
						"POST",
						"/v1/sessions",
						{
							agent: agent.body.id,
							environment_id: environment.body.id,
							initial_events: [message("First")],
						},
						"create-full",
					)
					expect((yield* create).status).toBe(500)
					const listed = yield* request<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
						"GET",
						"/v1/sessions",
					)
					const id = listed.body.data[0]?.id
					const send = (text: string) =>
						request("POST", `/v1/sessions/${id}/events`, { events: [message(text)] })
					expect((yield* send("Another")).status).toBe(200)
					for (let index = 0; index < MAX_PENDING_USER_MESSAGES; index += 1) {
						expect((yield* send(`wait ${index}`)).status).toBe(200)
					}
					for (let attempt = 0; attempt < 2; attempt += 1) {
						const refused = yield* create
						expect(refused.status).toBe(429)
						expect(refused.body.error?.code).toBe("session_queue_full")
					}

					resume.resolve()
					const settled = Effect.gen(function* () {
						// The queue first: a turn that takes it starts before the queue is empty.
						const waiting = yield* request<{ readonly data: ReadonlyArray<unknown> }>(
							"GET",
							`/v1/sessions/${id}/inputs`,
						)
						const session = yield* request<{ readonly status: string; readonly turn: number }>(
							"GET",
							`/v1/sessions/${id}`,
						)
						return session.body.status === "idle" && waiting.body.data.length === 0
							? session.body.turn
							: null
					}).pipe(
						Effect.repeat({
							until: (turn) => turn !== null,
							times: 1000,
							schedule: Schedule.spaced("10 millis"),
						}),
					)
					const before = (yield* settled) ?? 0
					expect(before).toBeGreaterThan(1)
					expect(asked).not.toContain("First")
					const created = yield* create
					expect(created.status).toBe(201)
					expect(created.body.id).toBe(id)
					expect(yield* settled).toBe(before + 1)
					expect(yield* create).toEqual(created)
					expect(yield* settled).toBe(before + 1)
					expect(asked.filter((text) => text === "First")).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			resume.resolve()
			await world.closeAll()
		}
	},
)

it(
	"asks to retry a repeating message that a session object of v0.0.9 cannot repeat, and holds none of it",
	{ timeout: 30_000 },
	async () => {
		let updated = false
		const world = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Done", 1, 1),
			{
				wrapSessionClient: (client) => ({
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							// v0.0.9 stores a message without reading its `repeat`.
							scheduleUserMessage: ({ repeat, ...input }) =>
								stub.scheduleUserMessage(updated ? { ...input, repeat } : input),
							resultTakenBy: (turn) =>
								updated
									? stub.resultTakenBy(turn)
									: orDieObjectUpdating(
											Effect.die(
												new TypeError(
													'The RPC receiver does not implement the method "resultTakenBy".',
												),
											),
										),
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const repeat = { expression: "0 9 1 1 *", timezone: "UTC" }
					const send = sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "Hello." }] },
								{
									id: "daily",
									type: "user.message",
									content: [{ type: "text", text: "Plan the day." }],
									repeat,
								},
							],
						},
					})
					const inputs = Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/inputs`,
							headers: AUTH_HEADERS,
						})
						return (yield* Effect.promise(() => response.json())) as { readonly data: unknown }
					})
					const refused = yield* send
					expect([refused.status, refused.headers.get("x-should-retry")]).toEqual([503, "true"])
					expect(yield* inputs).toMatchObject({ data: [] })
					expect((yield* world.sessionClient.service.forSession(session.id).getState()).turn).toBe(
						0,
					)

					updated = true
					expect((yield* send).status).toBe(200)
					expect(yield* inputs).toMatchObject({ data: [{ repeat }] })
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
