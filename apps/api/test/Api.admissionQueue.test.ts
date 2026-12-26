import { ADMISSION_WAIT_MS } from "@checkfu/sdk/Limits"
import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it, vi } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { RECOVERY_JOB_KIND } from "../src/Session/Session.do.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { forgottenReceipts } from "./helpers/ForgottenReceipts.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id
const message = (text: string, admission?: "queue" | "reject", actor?: string) => ({
	type: "user.message",
	content: [{ type: "text", text }],
	...(admission === undefined ? {} : { admission }),
	...(actor === undefined ? {} : { actor }),
})
const LIMITED = { status: 429, body: { error: { code: "workspace_concurrency_limited" } } }
const isState = (status: "idle" | "running", turn: number) =>
	Schema.is(Schema.Struct({ status: Schema.Literal(status), turn: Schema.Literal(turn) }))
const Events = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({
			type: Schema.String,
			error: Schema.optionalKey(
				Schema.Struct({
					type: Schema.String,
					message: Schema.String,
					retry_status: Schema.Struct({ type: Schema.String }),
				}),
			),
		}),
	),
})

type Reply = { readonly status: number; readonly body: unknown }
type Call = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Readonly<Record<string, string>>,
) => Effect.Effect<Reply>
type Hosted = ReturnType<typeof makePiDurableTestLayer>

const OUTPUT_SCHEMA = {
	type: "object",
	properties: { answer: { type: "string" } },
	required: ["answer"],
	additionalProperties: false,
}

/** The first message waiting for the session's next turn, once there is one. */
const waitingInput = (call: Call, session: string) =>
	call("GET", `/v1/sessions/${session}/inputs`).pipe(
		Effect.map(
			({ body }) =>
				Schema.decodeUnknownSync(
					Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
				)(body).data[0]?.id,
		),
		Effect.repeat({
			schedule: Schedule.spaced("10 millis"),
			times: 100,
			until: (id) => id !== undefined,
		}),
	)

/** Each model call waits until the test releases the message it answers. */
const gatedModel = () => {
	const gates = new Map<string, PromiseWithResolvers<void>>()
	const asked: Array<string> = []
	const gate = (text: string) => {
		const existing = gates.get(text)
		if (existing !== undefined) {
			return existing
		}
		const made = Promise.withResolvers<void>()
		gates.set(text, made)
		return made
	}
	let open = false
	return {
		asked,
		/** Answers every call from now on. */
		releaseAll: () => {
			open = true
			for (const { resolve } of gates.values()) {
				resolve()
			}
		},
		release: (text: string) => gate(text).resolve(),
		handler: (async (model, context) => {
			const last = context.messages.findLast((entry) => entry.role === "user")
			const content = last?.content
			const text =
				typeof content === "string"
					? content
					: (content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
			asked.push(text)
			if (!open) {
				await gate(text).promise
			}
			const reply = makeAssistantReply(model, null, "ok", 1, 1)
			return text === "refused"
				? { ...reply, stopReason: "error" as const, rawStopReason: "refusal" }
				: reply
		}) satisfies Parameters<typeof makePiDurableTestLayer>[0],
	}
}

const inWorld = async (
	handler: Parameters<typeof makePiDurableTestLayer>[0],
	body: (call: Call, hosted: Hosted) => Effect.Effect<void, never, SessionRunner>,
	options?: Parameters<typeof makePiDurableTestLayer>[1],
): Promise<void> => {
	const base = makePiDurableTestLayer(handler, options)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				yield* body(
					(method, path, payload, headers) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								...(payload === undefined ? {} : { body: payload }),
								headers: { ...AUTH_HEADERS, ...headers },
							})
							return { status: res.status, body: yield* Effect.promise(() => res.json()) }
						}),
					base,
				)
			}).pipe(Effect.scoped, Effect.provide(base.layer)),
		)
	} finally {
		await base.closeAll()
	}
}

const setUp = (call: Call, maxRunning: number, sessions: number) =>
	Effect.gen(function* () {
		const limits = { max_running_sessions: maxRunning }
		expect((yield* call("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, { limits })).status).toBe(
			200,
		)
		const agent = idOf(
			(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
		)
		const environment_id = idOf((yield* call("POST", "/v1/environments", { name: "E" })).body)
		const ids: Array<string> = []
		for (let n = 0; n < sessions; n++) {
			ids.push(idOf((yield* call("POST", "/v1/sessions", { agent, environment_id })).body))
		}
		return ids
	})

const waitFor = (call: Call, session: string, status: "idle" | "running", turn: number) =>
	call("GET", `/v1/sessions/${session}`).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("10 millis"),
			times: 500,
			until: (res) => isState(status, turn)(res.body),
		}),
		Effect.tap((res) =>
			Effect.sync(() =>
				expect(isState(status, turn)(res.body), JSON.stringify(res.body)).toBe(true),
			),
		),
	)

// Alarm time only moves forward, ten seconds a tick, so every alarm a tick arms is due at the next.
let alarmClock = 0

/** Fires each session's due alarms, as the platform would a few seconds later. */
const tick = (hosted: Hosted, ids: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		alarmClock = Math.max(alarmClock + 10_000, (yield* Clock.currentTimeMillis) + 5000)
		const at = alarmClock
		for (const id of ids) {
			yield* Effect.promise(() => hosted.sessionClient.controllerFor(id).fireAlarm(at))
		}
	})

it("keeps the slot of a running session that is asked to start its waiting message", async () => {
	const model = gatedModel()
	await inWorld(model.handler, (call) =>
		Effect.gen(function* () {
			const [first = "", second = ""] = yield* setUp(call, 1, 2)
			const send = (session: string, text: string) =>
				call("POST", `/v1/sessions/${session}/events`, { events: [message(text)] })
			yield* send(first, "one")
			yield* waitFor(call, first, "running", 1)
			yield* send(first, "two")
			const runner = yield* SessionRunner
			expect(yield* runner.admitQueued(SessionId.make(first), DEFAULT_WORKSPACE_ID)).toBe(false)
			expect(yield* send(second, "other")).toMatchObject(LIMITED)
			model.releaseAll()
			yield* waitFor(call, first, "idle", 2)
			expect(model.asked).toEqual(["one", "two"])
		}),
	)
})

it(
	"runs ten sessions sent work at once against a limit of five, the waiting ones in the order they joined",
	{
		timeout: 120_000,
	},
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const ids = yield* setUp(call, 5, 10)
				for (const [n, id] of ids.entries()) {
					const sent = yield* call("POST", `/v1/sessions/${id}/events`, {
						events: [message(`task-${n}`, "queue")],
					})
					expect(sent.status).toBe(200)
					expect(sent.body).toMatchObject({
						data: [
							n < 5
								? { queued: false, queue_reason: null, queue_position: null }
								: { queued: true, queue_reason: "running_session_limit", queue_position: n - 4 },
						],
					})
				}
				for (const id of ids.slice(0, 5)) {
					yield* waitFor(call, id, "running", 1)
				}
				for (const id of ids.slice(5)) {
					const session = yield* call("GET", `/v1/sessions/${id}`)
					expect(isState("idle", 0)(session.body)).toBe(true)
					const inputs = yield* call("GET", `/v1/sessions/${id}/inputs`)
					expect(inputs.body).toMatchObject({
						data: [
							{
								turn: 1,
								queue_reason: "running_session_limit",
								queue_position: ids.indexOf(id) - 4,
							},
						],
					})
					expect((yield* call("GET", `/v1/sessions/${id}/events`)).body).toMatchObject({
						data: [
							{ type: "user.message" },
							{ type: "session.status_queued", turn: 1, position: ids.indexOf(id) - 4 },
						],
					})
				}
				const behind = yield* call("POST", `/v1/sessions/${ids[0]}/events`, {
					events: [message("again")],
				})
				expect(behind.body).toMatchObject({
					data: [{ queued: true, queue_reason: "running_turn", queue_position: null }],
				})
				const inputs = yield* call("GET", `/v1/sessions/${ids[0]}/inputs`)
				expect(inputs.body).toMatchObject({ data: [{ queue_reason: "running_turn" }] })
				const again = (yield* Schema.decodeUnknownEffect(
					Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
				)(behind.body).pipe(Effect.orDie)).data[0]?.id
				yield* call("DELETE", `/v1/sessions/${ids[0]}/inputs/${again}`)
				// Each turn that ends lets exactly the next waiting session in, whichever asks first.
				for (let n = 0; n < 5; n++) {
					model.release(`task-${n}`)
					yield* waitFor(call, ids[n] ?? "", "idle", 1)
					yield* tick(hosted, [ids[n] ?? "", ...ids.slice(n + 5).toReversed()])
					yield* waitFor(call, ids[n + 5] ?? "", "running", 1)
					for (const later of ids.slice(n + 6)) {
						expect(isState("idle", 0)((yield* call("GET", `/v1/sessions/${later}`)).body)).toBe(
							true,
						)
					}
				}
				for (let n = 5; n < 10; n++) {
					model.release(`task-${n}`)
					yield* waitFor(call, ids[n] ?? "", "idle", 1)
				}
				expect(model.asked.slice(5)).toEqual(["task-5", "task-6", "task-7", "task-8", "task-9"])
			}),
		)
	},
)

it(
	"still refuses a message that does not ask to wait, even while others wait in line",
	{
		timeout: 60_000,
	},
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const [first = "", second = "", third = ""] = yield* setUp(call, 1, 3)
				const send = (session: string, body: ReturnType<typeof message>) =>
					call("POST", `/v1/sessions/${session}/events`, { events: [body] })
				expect((yield* send(first, message("one"))).status).toBe(200)
				yield* waitFor(call, first, "running", 1)
				expect(yield* send(second, message("two"))).toMatchObject(LIMITED)
				expect((yield* send(second, message("two", "queue"))).status).toBe(200)
				model.release("one")
				yield* waitFor(call, first, "idle", 1)
				yield* tick(hosted, [first])
				// The slot the first turn freed belongs to the session already waiting for it.
				expect(yield* send(third, message("three"))).toMatchObject(LIMITED)
				expect(yield* send(third, message("three", "reject"))).toMatchObject(LIMITED)
				yield* tick(hosted, [second])
				yield* waitFor(call, second, "running", 1)
				model.release("two")
				yield* waitFor(call, second, "idle", 1)
			}),
		)
	},
)

it(
	"drops a message that waited past the admission limit with a session.error of type admission_timeout",
	{
		timeout: 60_000,
	},
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				const send = (session: string, body: ReturnType<typeof message>) =>
					call("POST", `/v1/sessions/${session}/events`, { events: [body] })
				expect((yield* send(first, message("one"))).status).toBe(200)
				yield* waitFor(call, first, "running", 1)
				const queuedAt = yield* Clock.currentTimeMillis
				expect((yield* send(second, message("late", "queue"))).status).toBe(200)
				const late = yield* waitingInput(call, second)

				yield* Effect.promise(() =>
					hosted.sessionClient
						.controllerFor(second)
						.fireAlarm(queuedAt + ADMISSION_WAIT_MS + 60_000),
				)
				const events = yield* Schema.decodeUnknownEffect(Events)(
					(yield* call("GET", `/v1/sessions/${second}/events`)).body,
				).pipe(Effect.orDie)
				expect(
					events.data.flatMap((event) => (event.error === undefined ? [] : [event.error.type])),
				).toEqual(["admission_timeout"])
				// The session stays open, so the error must not say that it ended.
				expect(events.data.flatMap(({ error }) => error?.retry_status.type ?? [])).toEqual([
					"exhausted",
				])
				expect((yield* call("GET", `/v1/sessions/${second}`)).body).toMatchObject({
					status: "idle",
				})
				expect((yield* call("GET", `/v1/sessions/${second}/inputs`)).body).toMatchObject({
					data: [],
				})

				expect(yield* call("DELETE", `/v1/sessions/${second}/inputs/${late}`)).toMatchObject({
					status: 404,
					body: {
						error: {
							message: `No message ${late} waits in session ${second}. It joined a turn, was cancelled or was dropped after an hour in the queue, or was never sent to this session.`,
						},
					},
				})

				expect((yield* call("GET", `/v1/sessions/${second}/runs`)).body).toMatchObject({ data: [] })

				const waiting = yield* Effect.forkChild(
					call("POST", `/v1/sessions/${second}/runs`, {
						prompt: "later",
						admission: "queue",
						wait: true,
						timeout_ms: 2000,
					}),
				)
				yield* call("GET", `/v1/sessions/${second}/inputs`).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("10 millis"),
						times: 100,
						until: ({ body }) => JSON.stringify(body).includes("later"),
					}),
				)
				yield* Effect.promise(() =>
					hosted.sessionClient
						.controllerFor(second)
						.fireAlarm(queuedAt + 2 * ADMISSION_WAIT_MS + 120_000),
				)
				expect(yield* Fiber.join(waiting)).toMatchObject({
					status: 409,
					body: { error: { code: "admission_timeout" } },
				})

				model.release("one")
				yield* waitFor(call, first, "idle", 1)
				expect(isState("idle", 0)((yield* call("GET", `/v1/sessions/${second}`)).body)).toBe(true)
				expect(model.asked).toEqual(["one"])
			}),
		)
	},
)

it.each(["taken back", "dropped from the queue", "dropped after an earlier turn"] as const)(
	"ends a wait as soon as its message is %s, and says so",
	{ timeout: 60_000 },
	async (end) => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				const earlier = end === "dropped after an earlier turn" ? ["zero"] : []
				for (const text of earlier) {
					model.release(text)
					yield* call("POST", `/v1/sessions/${second}/events`, { events: [message(text)] })
					yield* waitFor(call, second, "idle", 1)
					yield* tick(hosted, [second])
				}
				yield* call("POST", `/v1/sessions/${first}/events`, { events: [message("one")] })
				yield* waitFor(call, first, "running", 1)
				const session = end === "taken back" ? first : second
				const queuedAt = yield* Clock.currentTimeMillis
				const waiting = yield* Effect.forkChild(
					Effect.timed(
						call("POST", `/v1/sessions/${session}/runs`, {
							prompt: "two",
							admission: "queue",
							wait: true,
							timeout_ms: 15_000,
						}),
					),
				)
				const input = yield* waitingInput(call, session)
				yield* Effect.sleep("200 millis")
				if (end === "taken back") {
					expect((yield* call("DELETE", `/v1/sessions/${session}/inputs/${input}`)).status).toBe(
						200,
					)
				} else {
					yield* Effect.promise(() =>
						hosted.sessionClient
							.controllerFor(session)
							.fireAlarm(Math.max(queuedAt, alarmClock) + ADMISSION_WAIT_MS + 60_000),
					)
				}
				const [took, answer] = yield* Fiber.join(waiting)
				expect(answer, `${Duration.toMillis(took)} ${JSON.stringify(answer)}`).toMatchObject({
					status: 409,
					body: {
						error: {
							code: end === "taken back" ? "message_cancelled" : "admission_timeout",
						},
					},
				})
				expect(Duration.toMillis(took)).toBeLessThan(5000)
				expect(model.asked).toEqual([...earlier, "one"])
			}).pipe(Effect.ensuring(Effect.sync(model.releaseAll))),
		)
	},
)

it(
	"runs a turn for its own sender after an earlier message was dropped from the queue",
	{
		timeout: 60_000,
	},
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				const send = (session: string, body: ReturnType<typeof message>) =>
					call("POST", `/v1/sessions/${session}/events`, { events: [body] })
				expect((yield* send(first, message("one"))).status).toBe(200)
				yield* waitFor(call, first, "running", 1)
				const queuedAt = yield* Clock.currentTimeMillis
				const late = yield* call("POST", `/v1/sessions/${second}/runs`, {
					prompt: "late",
					actor: "alice",
					admission: "queue",
					output_schema: OUTPUT_SCHEMA,
				})
				expect(late).toMatchObject({ status: 201, body: { status: "queued", actor: "alice" } })
				yield* Effect.promise(() =>
					hosted.sessionClient
						.controllerFor(second)
						.fireAlarm(queuedAt + ADMISSION_WAIT_MS + 60_000),
				)
				model.release("one")
				yield* waitFor(call, first, "idle", 1)
				yield* tick(hosted, [first])

				model.release("next")
				const next = yield* call("POST", `/v1/sessions/${second}/runs`, {
					prompt: "next",
					actor: "bob",
					wait: true,
				})
				expect(next.body).toMatchObject({
					turn: 1,
					status: "completed",
					actor: "bob",
					output_grade: null,
				})
				expect(model.asked).toEqual(["one", "next"])
				expect((yield* call("GET", `/v1/sessions/${second}/events`)).body).toMatchObject({
					data: expect.arrayContaining([
						expect.objectContaining({ content: [{ type: "text", text: "late" }], actor: "alice" }),
						expect.objectContaining({ content: [{ type: "text", text: "next" }], actor: "bob" }),
					]),
				})
			}),
		)
	},
)

it.each(["just after it", "once its receipt is gone", "when it is now scheduled"] as const)(
	"says that a repeated message was dropped from the queue, %s, and takes it under a new ID",
	{ timeout: 60_000 },
	async (when) => {
		const model = gatedModel()
		const { forget, wrapSessionClient } = forgottenReceipts()
		await inWorld(
			model.handler,
			(call, hosted) =>
				Effect.gen(function* () {
					const [first = "", second = ""] = yield* setUp(call, 1, 2)
					const send = (session: string, id: string, scheduled = {}) =>
						call("POST", `/v1/sessions/${session}/events`, {
							events: [{ id, ...message(id, "queue"), ...scheduled }],
						})
					expect((yield* send(first, "one")).status).toBe(200)
					yield* waitFor(call, first, "running", 1)
					const queuedAt = yield* Clock.currentTimeMillis
					expect((yield* send(second, "late")).status).toBe(200)
					yield* Effect.promise(() =>
						hosted.sessionClient
							.controllerFor(second)
							.fireAlarm(queuedAt + ADMISSION_WAIT_MS + 60_000),
					)
					if (when === "once its receipt is gone") {
						forget()
					}
					const scheduled =
						when === "when it is now scheduled"
							? {
									scheduled_for: DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 1 })),
								}
							: {}
					expect(yield* send(second, "late", scheduled)).toMatchObject({
						status: 409,
						body: {
							error: {
								code: "admission_timeout",
								message:
									"The message waited too long for a running slot and was dropped. Send it again as a new message.",
							},
						},
					})
					model.release("one")
					yield* waitFor(call, first, "idle", 1)
					yield* tick(hosted, [first])
					model.release("again")
					expect((yield* send(second, "again")).status).toBe(200)
					yield* waitFor(call, second, "idle", 1)
					expect(model.asked).toEqual(["one", "again"])
				}).pipe(Effect.ensuring(Effect.sync(() => model.release("one")))),
			{ wrapSessionClient },
		)
	},
)

it.each(["the message was taken back", "the session was deleted"] as const)(
	"does not ask for the message again, or keep its place, when %s while it waited",
	{ timeout: 60_000 },
	async (why) => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const [first = "", second = "", third = ""] = yield* setUp(call, 1, 3)
				yield* call("POST", `/v1/sessions/${first}/events`, { events: [message("one")] })
				yield* waitFor(call, first, "running", 1)
				const waiting = yield* Effect.forkChild(
					call("POST", `/v1/sessions/${second}/runs`, {
						prompt: "late",
						admission: "queue",
						wait: true,
						timeout_ms: 2000,
					}),
				)
				const input = yield* waitingInput(call, second)
				const removed = yield* call(
					"DELETE",
					why === "the session was deleted"
						? `/v1/sessions/${second}`
						: `/v1/sessions/${second}/inputs/${input}`,
				)
				expect(removed.status).toBeLessThan(300)
				expect((yield* Fiber.join(waiting)).status).toBe(
					why === "the session was deleted" ? 404 : 409,
				)
				model.release("one")
				yield* waitFor(call, first, "idle", 1)
				// A session with no message left gives its place up when it next looks at the queue.
				yield* tick(hosted, why === "the session was deleted" ? [first] : [first, second])
				const next = yield* call("POST", `/v1/sessions/${third}/events`, {
					events: [message("three")],
				})
				expect(next.status, JSON.stringify(next.body)).toBe(200)
				yield* waitFor(call, third, "running", 1)
				model.release("three")
				yield* waitFor(call, third, "idle", 1)
			}),
		)
	},
)

it(
	"drops a run's settings when its message is taken back, and keeps those of one still waiting",
	{
		timeout: 60_000,
	},
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call) =>
			Effect.gen(function* () {
				const [alone = "", shared = ""] = yield* setUp(call, 2, 2)
				for (const session of [alone, shared]) {
					yield* call("POST", `/v1/sessions/${session}/events`, { events: [message("one")] })
					yield* waitFor(call, session, "running", 1)
					yield* call("POST", `/v1/sessions/${session}/runs`, {
						prompt: "late",
						output_schema: OUTPUT_SCHEMA,
						output_schema_retries: 0,
					})
				}
				const input = yield* waitingInput(call, alone)
				expect((yield* call("DELETE", `/v1/sessions/${alone}/inputs/${input}`)).status).toBe(200)
				const extra = yield* call("POST", `/v1/sessions/${shared}/events`, {
					events: [message("extra")],
				})
				const sent = (yield* Schema.decodeUnknownEffect(
					Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
				)(extra.body).pipe(Effect.orDie)).data[0]?.id
				expect((yield* call("DELETE", `/v1/sessions/${shared}/inputs/${sent}`)).status).toBe(200)
				model.release("one")
				yield* waitFor(call, alone, "idle", 1)
				yield* waitFor(call, shared, "running", 2)
				model.release("next")
				const next = yield* call("POST", `/v1/sessions/${alone}/runs`, {
					prompt: "next",
					wait: true,
				})
				expect(next.body).toMatchObject({ status: "completed", output_grade: null })
				expect(model.asked).toContain("next")
				const kept = model.asked.find((text) => text.startsWith("late\n\nEnd with a final reply"))
				expect(kept).toBeDefined()
				model.release(kept ?? "")
				yield* waitFor(call, shared, "idle", 2)
			}),
		)
	},
)

it.each(["default", "created"] as const)(
	"lets a message that does not say wait when the %s workspace queues, and still refuses one that asks for it",
	{ timeout: 60_000 },
	async (which) => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const workspace =
					which === "default"
						? DEFAULT_WORKSPACE_ID
						: idOf((yield* call("POST", "/v1/workspaces", { name: "Alpha" })).body)
				const within: Call = (method, path, payload) =>
					call(method, path, payload, { [WORKSPACE_HEADER]: workspace })
				const limits = { max_running_sessions: 1, when_full: "queue" }
				const set = yield* call("POST", `/v1/workspaces/${workspace}`, { limits })
				expect(set).toMatchObject({ status: 200, body: { limits } })
				const agent = idOf(
					(yield* within("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })).body,
				)
				const environment_id = idOf((yield* within("POST", "/v1/environments", { name: "E" })).body)
				const open = within("POST", "/v1/sessions", { agent, environment_id }).pipe(
					Effect.map(({ body }) => idOf(body)),
				)
				const first = yield* open
				const second = yield* open
				const send = (session: string, body: ReturnType<typeof message>) =>
					within("POST", `/v1/sessions/${session}/events`, { events: [body] })
				yield* send(first, message("one"))
				yield* waitFor(within, first, "running", 1)
				expect(yield* within("POST", "/v1/runs", { agent, prompt: "once" })).toMatchObject(LIMITED)
				expect(yield* send(second, message("two", "reject"))).toMatchObject(LIMITED)
				expect((yield* send(second, message("two"))).status).toBe(200)
				model.release("one")
				yield* waitFor(within, first, "idle", 1)
				yield* tick(hosted, [first, second])
				yield* waitFor(within, second, "running", 1)
				model.release("two")
				yield* waitFor(within, second, "idle", 1)
			}),
		)
	},
)

const Runs = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({
			turn: Schema.Finite,
			status: Schema.String,
			actor: Schema.NullOr(Schema.String),
			output_grade: Schema.Unknown,
		}),
	),
})
const runsOf = (call: Call, session: string) =>
	call("GET", `/v1/sessions/${session}/runs`).pipe(
		Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Runs)(body)),
		Effect.orDie,
		Effect.map(({ data }) =>
			data.map((run) => [run.turn, run.status, run.actor, run.output_grade !== null]),
		),
	)
interface RunOptions {
	readonly admission?: "queue"
	readonly wait?: boolean
	readonly timeout_ms?: number
	readonly output_schema?: typeof OUTPUT_SCHEMA
	readonly output_schema_retries?: number
}
const ask = (call: Call, session: string, prompt: string, actor?: string, more: RunOptions = {}) =>
	call("POST", `/v1/sessions/${session}/runs`, {
		prompt,
		...(actor === undefined ? {} : { actor }),
		...more,
	})

it(
	"gives each sender's waiting messages a turn of their own, in the order they came",
	{ timeout: 60_000 },
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call) =>
			Effect.gen(function* () {
				const [session = ""] = yield* setUp(call, 2, 1)
				yield* ask(call, session, "one", "alice")
				yield* waitFor(call, session, "running", 1)
				const schema = { output_schema: OUTPUT_SCHEMA, output_schema_retries: 0 }
				expect((yield* ask(call, session, "a", "alice", schema)).body).toMatchObject({ turn: 2 })
				expect((yield* ask(call, session, "b1", "bob")).body).toMatchObject({ turn: 3 })
				expect((yield* ask(call, session, "b2", "bob")).body).toMatchObject({ turn: 3 })
				expect((yield* ask(call, session, "c", undefined, schema)).body).toMatchObject({ turn: 4 })
				expect((yield* ask(call, session, "d", "alice")).body).toMatchObject({ turn: 5 })
				expect(yield* runsOf(call, session)).toEqual([
					[1, "running", "alice", false],
					[2, "queued", "alice", false],
					[3, "queued", "bob", false],
					[4, "queued", null, false],
					[5, "queued", "alice", false],
				])
				model.releaseAll()
				yield* waitFor(call, session, "idle", 5)
				expect(model.asked.map((text) => text.split("\n\nEnd with")[0])).toEqual([
					"one",
					"a",
					"b1\nb2",
					"c",
					"d",
				])
				expect(yield* runsOf(call, session)).toEqual([
					[1, "completed", "alice", false],
					[2, "completed", "alice", true],
					[3, "completed", "bob", false],
					[4, "completed", null, true],
					[5, "completed", "alice", false],
				])
			}),
		)
	},
)

it(
	"starts the turn already waiting in an idle session before another sender's new message",
	{ timeout: 60_000 },
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call, hosted) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				yield* ask(call, first, "one")
				yield* waitFor(call, first, "running", 1)
				yield* ask(call, second, "a", "alice", { admission: "queue" })
				model.releaseAll()
				yield* waitFor(call, first, "idle", 1)
				yield* tick(hosted, [first])
				const next = yield* ask(call, second, "b", "bob", { wait: true })
				expect(next.body).toMatchObject({ turn: 2, status: "completed", actor: "bob" })
				expect(yield* runsOf(call, second)).toEqual([
					[1, "completed", "alice", false],
					[2, "completed", "bob", false],
				])
				expect(model.asked).toEqual(["one", "a", "b"])
			}),
		)
	},
)

it(
	"answers a waiting run at once when a refusal holds an earlier sender's turn before it",
	{ timeout: 60_000 },
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call) =>
			Effect.gen(function* () {
				const [session = ""] = yield* setUp(call, 1, 1)
				yield* ask(call, session, "refused", "alice")
				yield* waitFor(call, session, "running", 1)
				yield* ask(call, session, "a", "alice")
				const waiting = yield* Effect.forkChild(
					ask(call, session, "b", "bob", { wait: true, timeout_ms: 20_000 }),
				)
				yield* call("GET", `/v1/sessions/${session}/inputs`).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("10 millis"),
						times: 100,
						until: ({ body }) => JSON.stringify(body).includes('"b"'),
					}),
				)
				const releasedAt = yield* Clock.currentTimeMillis
				model.releaseAll()
				expect((yield* Fiber.join(waiting)).body).toMatchObject({
					turn: 3,
					status: "queued",
					held_by: { type: "refusal" },
				})
				expect((yield* Clock.currentTimeMillis) - releasedAt).toBeLessThan(10_000)
			}),
		)
	},
)

it(
	"is not settled while a message waits behind a turn whose message was taken back",
	{ timeout: 60_000 },
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				yield* ask(call, first, "one")
				yield* waitFor(call, first, "running", 1)
				yield* ask(call, second, "a", "alice", { admission: "queue" })
				const input = yield* waitingInput(call, second)
				yield* ask(call, second, "b", "bob", { admission: "queue" })
				yield* call("DELETE", `/v1/sessions/${second}/inputs/${input}`)
				const queued = yield* runsOf(call, second)
				const read = call("GET", `/v1/sessions/${second}`)
				const behind = (yield* read).body
				yield* call("DELETE", `/v1/sessions/${second}/inputs/${yield* waitingInput(call, second)}`)
				const empty = (yield* read).body
				model.releaseAll()
				expect(queued).toEqual([[2, "queued", "bob", false]])
				expect(behind).toMatchObject({ status: "idle", settled: false })
				expect(empty).toMatchObject({ status: "idle", settled: true })
			}),
		)
	},
)

it(
	"lists, replays and forks no run for a turn whose only message was taken back",
	{ timeout: 60_000 },
	async () => {
		const model = gatedModel()
		await inWorld(model.handler, (call) =>
			Effect.gen(function* () {
				const [session = ""] = yield* setUp(call, 2, 1)
				yield* ask(call, session, "one", "alice")
				yield* waitFor(call, session, "running", 1)
				yield* ask(call, session, "a", "alice")
				const input = yield* waitingInput(call, session)
				yield* ask(call, session, "b", "bob")
				expect((yield* call("DELETE", `/v1/sessions/${session}/inputs/${input}`)).status).toBe(200)
				const fork = yield* call("POST", `/v1/sessions/${session}/fork`, {})
				const forked = (yield* runsOf(call, idOf(fork.body))).map(([turn]) => turn)
				model.releaseAll()
				yield* waitFor(call, session, "idle", 3)
				expect(yield* runsOf(call, session)).toEqual([
					[1, "completed", "alice", false],
					[3, "completed", "bob", false],
				])
				// Its message came while turn 1 ran, so there is no point before it to replay from.
				const replayed = yield* call("POST", `/v1/sessions/${session}/replay`, { turn: 3 })
				expect({ forked, replayed: replayed.status }).toEqual({ forked: [1, 3], replayed: 409 })
				expect((yield* ask(call, session, "c", "carol", { wait: true })).body).toMatchObject({
					turn: 4,
					status: "completed",
				})
			}),
		)
	},
)

/** Runs in a world whose clock the test moves; a failed check still ends the model calls it held. */
const inMovedWorld = async (
	body: (
		call: Call,
		hosted: Hosted,
		model: ReturnType<typeof gatedModel>,
		advance: (minutes: number) => void,
	) => Effect.Effect<void, never, SessionRunner>,
) => {
	const real = Date.now
	let ahead = 0
	const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + ahead)
	const model = gatedModel()
	const advance = (minutes: number) => {
		ahead += minutes * 60_000
	}
	try {
		await inWorld(model.handler, (call, hosted) =>
			body(call, hosted, model, advance).pipe(Effect.ensuring(Effect.sync(model.releaseAll))),
		)
	} finally {
		spy.mockRestore()
	}
}

const wake = (hosted: Hosted, session: string) =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		Effect.promise(() => hosted.sessionClient.controllerFor(session).fireAlarm(now + 5000)),
	)

const waitingIds = (call: Call, session: string) =>
	call("GET", `/v1/sessions/${session}/inputs`).pipe(
		Effect.map(({ body }) =>
			Schema.decodeUnknownSync(
				Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
			)(body).data.map(({ id }) => id),
		),
	)

const timeouts = (call: Call, session: string) =>
	call("GET", `/v1/sessions/${session}/events`).pipe(
		Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Events)(body)),
		Effect.orDie,
		Effect.map(({ data }) =>
			data.flatMap(({ error }) =>
				error?.type === "admission_timeout"
					? [error.message.replace(/^.*dropped: (.*)\.$/, "$1")]
					: [],
			),
		),
	)

it(
	"gives each message in the queue its own hour, and the later one starts once a slot frees",
	{ timeout: 60_000 },
	async () => {
		await inMovedWorld((call, hosted, model, advance) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				yield* ask(call, first, "one")
				yield* waitFor(call, first, "running", 1)
				// The workspace learns from this that the slot is taken for as long as the turn runs.
				yield* wake(hosted, first)
				yield* ask(call, second, "a", "alice", { admission: "queue" })
				const [a = ""] = yield* waitingIds(call, second)
				advance(30)
				yield* ask(call, second, "b", "bob", { admission: "queue" })
				const b = (yield* waitingIds(call, second)).filter((id) => id !== a)
				expect(b).toHaveLength(1)
				advance(29)
				yield* ask(call, second, "c", "carol", { admission: "queue" })
				const c = (yield* waitingIds(call, second)).filter((id) => id !== a && !b.includes(id))
				expect(c).toHaveLength(1)

				advance(2)
				yield* wake(hosted, second)
				expect(yield* timeouts(call, second)).toEqual([a])
				expect(yield* waitingIds(call, second)).toEqual([...b, ...c])
				advance(30)
				yield* wake(hosted, second)
				expect(yield* timeouts(call, second)).toEqual([a, ...b])
				expect(yield* waitingIds(call, second)).toEqual(c)

				model.releaseAll()
				yield* waitFor(call, first, "idle", 1)
				yield* wake(hosted, first)
				advance(6)
				yield* wake(hosted, second)
				yield* Effect.promise(() => vi.waitFor(() => expect(model.asked).toEqual(["one", "c"])))
			}),
		)
	},
)

it(
	"keeps a message that never asked to wait when a later one's hour in the queue ends",
	{ timeout: 60_000 },
	async () => {
		await inMovedWorld((call, hosted, model, advance) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				yield* ask(call, first, "refused", "alice")
				yield* waitFor(call, first, "running", 1)
				// The workspace learns from this that the slot is taken for as long as the turn runs.
				yield* wake(hosted, first)
				yield* ask(call, second, "two", "alice", { admission: "queue" })
				// It waits for the running turn, not for a slot, and the refusal that ends the turn holds it back.
				yield* ask(call, first, "plain", "alice")
				const plain = yield* waitingIds(call, first)
				model.release("refused")
				yield* waitFor(call, first, "idle", 1)
				yield* wake(hosted, first)
				yield* wake(hosted, second)
				yield* waitFor(call, second, "running", 1)
				advance(1)
				yield* wake(hosted, second)
				expect(yield* waitingIds(call, first)).toEqual(plain)

				yield* ask(call, first, "queued", "alice", { admission: "queue" })
				const queued = (yield* waitingIds(call, first)).filter((id) => !plain.includes(id))
				expect(queued).toHaveLength(1)
				advance(61)
				yield* wake(hosted, first)
				expect(yield* timeouts(call, first)).toEqual(queued)
				expect(yield* waitingIds(call, first)).toEqual(plain)

				model.releaseAll()
				yield* waitFor(call, second, "idle", 1)
				yield* wake(hosted, second)
				yield* (yield* SessionRunner).recoverSessionFromAlarm(
					SessionId.make(first),
					DEFAULT_WORKSPACE_ID,
				)
				expect(yield* waitingIds(call, first)).toEqual(plain)
				yield* ask(call, first, "next", "alice")
				yield* waitFor(call, first, "idle", 2)
				expect(model.asked).toEqual(["refused", "two", expect.stringContaining("plain")])
			}),
		)
	},
)

it(
	"gives a message a full hour after the one that waited before it was taken back",
	{ timeout: 60_000 },
	async () => {
		await inMovedWorld((call, hosted, model, advance) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				yield* ask(call, first, "one")
				yield* waitFor(call, first, "running", 1)
				// The workspace learns from this that the slot is taken for as long as the turn runs.
				yield* wake(hosted, first)
				yield* ask(call, second, "a", "alice", { admission: "queue" })
				const [a = ""] = yield* waitingIds(call, second)
				advance(50)
				yield* call("DELETE", `/v1/sessions/${second}/inputs/${a}`)
				yield* ask(call, second, "b", "alice", { admission: "queue" })
				const b = yield* waitingIds(call, second)
				expect(b).toHaveLength(1)
				advance(20)
				yield* wake(hosted, second)
				expect(yield* timeouts(call, second)).toEqual([])
				expect(yield* waitingIds(call, second)).toEqual(b)
				advance(40)
				yield* wake(hosted, second)
				expect(yield* timeouts(call, second)).toEqual(b)
				expect(yield* waitingIds(call, second)).toEqual([])
			}),
		)
	},
)

it(
	"gives no later message the run ID of one that was dropped from the queue",
	{ timeout: 60_000 },
	async () => {
		await inMovedWorld((call, hosted, model, advance) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				model.release("zero")
				yield* ask(call, second, "zero", "alice")
				yield* waitFor(call, second, "idle", 1)
				yield* wake(hosted, second)
				yield* ask(call, first, "one", "alice")
				yield* waitFor(call, first, "running", 1)
				// The workspace learns from this that the slot is taken for as long as the turn runs.
				yield* wake(hosted, first)
				const late = idOf((yield* ask(call, second, "late", "alice", { admission: "queue" })).body)
				advance(61)
				yield* wake(hosted, second)
				expect(yield* timeouts(call, second)).toHaveLength(1)

				model.releaseAll()
				yield* waitFor(call, first, "idle", 1)
				yield* wake(hosted, first)
				const next = idOf((yield* ask(call, second, "next", "bob")).body)
				yield* Effect.promise(() =>
					vi.waitFor(() => expect(model.asked).toEqual(["zero", "one", "next"])),
				)
				expect(next).not.toBe(late)
				expect((yield* call("GET", `/v1/sessions/${second}/runs/${late}`)).status).toBe(404)
				expect((yield* call("GET", `/v1/sessions/${second}/runs/${next}`)).body).toMatchObject({
					actor: "bob",
				})
			}),
		)
	},
)

it(
	"keeps the run IDs of messages dropped before a new session ran a turn, all but the first turn's",
	{ timeout: 60_000 },
	async () => {
		await inMovedWorld((call, hosted, model, advance) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				yield* ask(call, first, "one", "alice")
				yield* waitFor(call, first, "running", 1)
				// The workspace learns from this that the slot is taken for as long as the turn runs.
				yield* wake(hosted, first)
				yield* ask(call, second, "a", "alice", { admission: "queue" })
				const bobs = idOf((yield* ask(call, second, "b", "bob", { admission: "queue" })).body)
				advance(61)
				yield* wake(hosted, second)
				expect(yield* waitingIds(call, second)).toEqual([])

				model.releaseAll()
				yield* waitFor(call, first, "idle", 1)
				yield* wake(hosted, first)
				expect((yield* ask(call, second, "c", "carol")).body).toMatchObject({ turn: 1 })
				yield* waitFor(call, second, "idle", 1)
				expect((yield* ask(call, second, "d", "dave")).body).toMatchObject({ turn: 3 })
				yield* waitFor(call, second, "idle", 3)
				expect((yield* call("GET", `/v1/sessions/${second}/runs/${bobs}`)).status).toBe(404)
				expect(model.asked).toEqual(["one", "c", "d"])
			}),
		)
	},
)

it(
	"starts a message with no record that it queued once a slot frees, also after a refusal",
	{ timeout: 60_000 },
	async () => {
		await inMovedWorld((call, hosted, model, advance) =>
			Effect.gen(function* () {
				const [first = "", second = ""] = yield* setUp(call, 1, 2)
				model.release("refused")
				yield* ask(call, first, "refused", "alice")
				yield* waitFor(call, first, "idle", 1)
				yield* wake(hosted, first)
				yield* ask(call, second, "two", "alice")
				yield* waitFor(call, second, "running", 1)
				// The workspace learns from this that the slot is taken for as long as the turn runs.
				yield* wake(hosted, second)
				yield* ask(call, first, "queued", "alice", { admission: "queue" })
				const queued = yield* waitingIds(call, first)
				// As v0.0.9 left it, or an object that stopped right after it took the message.
				hosted.sessionClient
					.dbFor(first)
					.exec("DELETE FROM events WHERE type = 'session.status_queued'")
				advance(61)
				yield* wake(hosted, first)
				expect(yield* timeouts(call, first)).toEqual([])
				expect(yield* waitingIds(call, first)).toEqual(queued)

				model.releaseAll()
				yield* waitFor(call, second, "idle", 1)
				yield* wake(hosted, second)
				// Here the test makes the call of the recovery alarm, which this world leaves out.
				expect(
					hosted.sessionClient
						.dbFor(first)
						.prepare("SELECT COUNT(*) AS armed FROM alarm_jobs WHERE kind = ?")
						.get(RECOVERY_JOB_KIND),
				).toEqual({ armed: 1 })
				yield* (yield* SessionRunner).recoverSessionFromAlarm(
					SessionId.make(first),
					DEFAULT_WORKSPACE_ID,
				)
				yield* waitFor(call, first, "idle", 2)
				expect(model.asked).toEqual(["refused", "two", "queued"])
			}),
		)
	},
)

const EvalRunView = Schema.Struct({
	id: Schema.String,
	status: Schema.String,
	created_at: Schema.String,
	completed_at: Schema.NullOr(Schema.String),
	results: Schema.Array(
		Schema.Struct({
			session_id: Schema.String,
			run_status: Schema.NullOr(Schema.String),
			passed: Schema.NullOr(Schema.Boolean),
			grades: Schema.Array(
				Schema.Struct({ type: Schema.String, reason: Schema.NullOr(Schema.String) }),
			),
		}),
	),
})

const evalRunOf = (body: unknown) => Schema.decodeUnknownSync(EvalRunView)(body)

it.each(["first", "last", "alone"] as const)(
	"completes an eval run with nobody reading it when a case dropped from the queue ends %s",
	{ timeout: 60_000 },
	async (ends) => {
		await inMovedWorld((call, hosted, model, advance) =>
			Effect.gen(function* () {
				const [other = ""] = yield* setUp(call, 1, 1)
				if (ends === "alone") {
					yield* ask(call, other, "other")
					yield* waitFor(call, other, "running", 1)
					yield* wake(hosted, other)
				}
				const agent = idOf(
					(yield* call("POST", "/v1/agents", { name: "Answer", model: "gpt-4o-mini" })).body,
				)
				const set = idOf(
					(yield* call("POST", "/v1/eval_sets", {
						name: "Waiting",
						cases: ["a", "b"].map((id) => ({ id, input: id, expected: "ok" })),
						graders: [{ type: "exact_match" }],
					})).body,
				)
				const hook = idOf(
					(yield* call("POST", "/v1/webhooks", {
						url: "https://hooks.example.com/evals",
						event_types: ["eval_run.completed"],
					})).body,
				)
				const announced = Effect.map(call("GET", `/v1/webhooks/${hook}/deliveries`), ({ body }) =>
					Schema.decodeUnknownSync(
						Schema.Struct({ data: Schema.Array(Schema.Struct({ event_id: Schema.String })) }),
					)(body).data.map(({ event_id }) => event_id),
				)
				const run = evalRunOf(
					(yield* call("POST", "/v1/eval_runs", { eval_set_id: set, agent_id: agent })).body,
				)
				const sessions = run.results.map(({ session_id }) => session_id)
				const queued: Array<string> = []
				for (const id of sessions) {
					if ((yield* waitingIds(call, id)).length > 0) {
						queued.push(id)
					}
				}
				expect(queued).toHaveLength(ends === "alone" ? 2 : 1)
				const started = sessions.filter((id) => !queued.includes(id))
				for (const id of started) {
					yield* waitFor(call, id, "running", 1)
					yield* wake(hosted, id)
				}
				const answer = Effect.gen(function* () {
					model.releaseAll()
					for (const id of started) {
						yield* waitFor(call, id, "idle", 1)
						yield* wake(hosted, id)
					}
				})
				const drop = Effect.gen(function* () {
					advance(61)
					for (const id of queued) {
						yield* wake(hosted, id)
						expect(yield* timeouts(call, id)).toHaveLength(1)
						yield* wake(hosted, id)
					}
				})
				if (ends === "last") {
					yield* answer
					expect(yield* announced).toEqual([])
					yield* drop
				} else {
					yield* drop
					if (ends === "first") {
						expect(yield* announced).toEqual([])
						yield* answer
					}
				}
				yield* announced.pipe(
					Effect.repeat({
						schedule: Schedule.spaced("20 millis"),
						times: 100,
						until: (events) => events.length > 0,
					}),
				)
				expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])

				const read = evalRunOf((yield* call("GET", `/v1/eval_runs/${run.id}`)).body)
				expect(read.status).toBe("completed")
				expect(
					Date.parse(read.completed_at ?? "") - Date.parse(read.created_at),
				).toBeGreaterThanOrEqual(ADMISSION_WAIT_MS)
				for (const result of read.results) {
					expect(result).toMatchObject(
						queued.includes(result.session_id)
							? {
									run_status: null,
									passed: false,
									grades: [{ type: "run", reason: expect.stringContaining("waited too long") }],
								}
							: { run_status: "completed", passed: true },
					)
				}
				expect(model.asked.filter((text) => text !== "other")).toHaveLength(started.length)
			}),
		)
	},
)

it(
	"has nothing left to deliver for a dropped case whose eval set was deleted while it waited",
	{ timeout: 60_000 },
	async () => {
		await inMovedWorld((call, hosted, _model, advance) =>
			Effect.gen(function* () {
				const [other = ""] = yield* setUp(call, 1, 1)
				yield* ask(call, other, "other")
				yield* waitFor(call, other, "running", 1)
				yield* wake(hosted, other)
				const agent = idOf(
					(yield* call("POST", "/v1/agents", { name: "Answer", model: "gpt-4o-mini" })).body,
				)
				const set = idOf(
					(yield* call("POST", "/v1/eval_sets", {
						name: "Deleted",
						cases: [{ id: "a", input: "a", expected: "ok" }],
						graders: [{ type: "exact_match" }],
					})).body,
				)
				const run = evalRunOf(
					(yield* call("POST", "/v1/eval_runs", { eval_set_id: set, agent_id: agent })).body,
				)
				const session = run.results[0]?.session_id ?? ""
				expect(yield* waitingIds(call, session)).toHaveLength(1)
				expect((yield* call("DELETE", `/v1/eval_sets/${set}`)).status).toBe(200)
				advance(61)
				yield* wake(hosted, session)
				expect(yield* timeouts(call, session)).toHaveLength(1)
				yield* wake(hosted, session)
				expect(
					hosted.sessionClient
						.dbFor(session)
						.prepare(
							"SELECT attempts, last_error FROM tenant_outbox WHERE kind = 'eval_settlement'",
						)
						.all(),
				).toEqual([])
			}),
		)
	},
)
