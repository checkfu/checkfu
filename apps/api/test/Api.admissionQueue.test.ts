import { ADMISSION_WAIT_MS } from "@checkfu/sdk/Limits"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id
const message = (text: string, admission?: "queue" | "reject") => ({
	type: "user.message",
	content: [{ type: "text", text }],
	...(admission === undefined ? {} : { admission }),
})
const LIMITED = { status: 429, body: { error: { code: "workspace_concurrency_limited" } } }
const isState = (status: "idle" | "running", turn: number) =>
	Schema.is(Schema.Struct({ status: Schema.Literal(status), turn: Schema.Literal(turn) }))
const Events = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({
			type: Schema.String,
			error: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
		}),
	),
})

type Reply = { readonly status: number; readonly body: unknown }
type Call = (method: string, path: string, payload?: unknown) => Effect.Effect<Reply>
type Hosted = ReturnType<typeof makePiDurableTestLayer>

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
	return {
		asked,
		release: (text: string) => gate(text).resolve(),
		handler: (async (model, context) => {
			const last = context.messages.findLast((entry) => entry.role === "user")
			const content = last?.content
			const text =
				typeof content === "string"
					? content
					: (content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
			asked.push(text)
			await gate(text).promise
			return makeAssistantReply(model, null, "ok", 1, 1)
		}) satisfies Parameters<typeof makePiDurableTestLayer>[0],
	}
}

const inWorld = async (
	handler: Parameters<typeof makePiDurableTestLayer>[0],
	body: (call: Call, hosted: Hosted) => Effect.Effect<void>,
): Promise<void> => {
	const base = makePiDurableTestLayer(handler)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				yield* body(
					(method, path, payload) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								...(payload === undefined ? {} : { body: payload }),
								headers: { ...AUTH_HEADERS },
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
				}
				for (const id of ids.slice(0, 5)) {
					yield* waitFor(call, id, "running", 1)
				}
				for (const id of ids.slice(5)) {
					const session = yield* call("GET", `/v1/sessions/${id}`)
					expect(isState("idle", 0)(session.body)).toBe(true)
					const inputs = yield* call("GET", `/v1/sessions/${id}/inputs`)
					expect(inputs.body).toMatchObject({ data: [{ turn: 1 }] })
				}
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
				expect((yield* call("GET", `/v1/sessions/${second}/inputs`)).body).toMatchObject({
					data: [],
				})

				model.release("one")
				yield* waitFor(call, first, "idle", 1)
				expect(isState("idle", 0)((yield* call("GET", `/v1/sessions/${second}`)).body)).toBe(true)
				expect(model.asked).toEqual(["one"])
			}),
		)
	},
)
