import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { SessionMachine } from "@checkfu/sdk/Schemas"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { MachineStatus } from "../src/Workspace/WorkspaceShapes.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

const Read = Schema.Struct({
	status: Schema.String,
	settled: Schema.Boolean,
	machine: Schema.optionalKey(SessionMachine),
})

it("says when nothing more happens in a session, its subagents and its machine", async () => {
	const gates = new Map([
		["slow", Promise.withResolvers<void>()],
		["child", Promise.withResolvers<void>()],
	])
	let machine: MachineStatus = { services: [], machine: null, working: false }
	let answers = true
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model, context) => {
			await gates.get(extractLastUserText(context))?.promise
			return makeAssistantReply(model, null, "ok", 1, 1)
		},
		{
			machineStatus: () => {
				if (!answers) {
					throw new Error("Network connection lost.")
				}
				return machine
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					}).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())))
				const { id } = yield* createIdleSession(fetch)
				const read = call("GET", `/v1/sessions/${id}`).pipe(
					Effect.flatMap(Schema.decodeUnknownEffect(Schema.toCodecJson(Read))),
				)
				const send = (session: string, text: string, more = {}) =>
					call("POST", `/v1/sessions/${session}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text }], ...more }],
					})
				expect(yield* read).toEqual({ status: "idle", settled: true })

				yield* send(id, "slow")
				expect(yield* read).toEqual({ status: "running", settled: false })
				gates.get("slow")?.resolve()
				yield* waitForSession(fetch, id, ({ status }) => status === "idle")
				expect(yield* read).toEqual({ status: "idle", settled: true })

				yield* send(id, "later", { scheduled_for: "2099-01-01T00:00:00Z" })
				expect((yield* read).settled).toBe(true)

				const child = yield* createIdleSession(fetch)
				yield* (yield* SessionClient).forSession(id).recordSubagentSession(child.id, 1)
				expect((yield* read).settled).toBe(true)
				yield* send(child.id, "child")
				expect(yield* read).toEqual({ status: "idle", settled: false })
				gates.get("child")?.resolve()
				yield* waitForSession(fetch, child.id, ({ status }) => status === "idle")
				expect((yield* read).settled).toBe(true)

				machine = {
					services: [],
					machine: { state: "awake", reason: "background_process", sleepsAt: 1_800_000_000_000 },
					working: true,
				}
				const held = yield* read
				expect(held.settled).toBe(false)
				expect(held.machine).toMatchObject({ state: "awake", reason: "background_process" })
				machine = {
					services: [],
					machine: { state: "unknown", seenAt: 1_800_000_000_000 },
					working: false,
				}
				const unknown = yield* read
				expect(unknown.settled).toBe(true)
				expect(unknown.machine).toMatchObject({
					state: "unknown",
					runner_seen_at: DateTime.makeUnsafe(1_800_000_000_000),
				})
				machine = { services: [], machine: { state: "asleep" }, working: false }
				expect(yield* read).toEqual({
					status: "idle",
					settled: true,
					machine: { state: "asleep" },
				})
				answers = false
				expect(yield* read).toEqual({
					status: "idle",
					settled: false,
					machine: { state: "unreadable" },
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		for (const gate of gates.values()) {
			gate.resolve()
		}
		await closeAll()
	}
}, 20_000)

it("is not settled when a turn starts while the session is read", async () => {
	let meanwhile = () => {}
	let afterTurn = Promise.withResolvers<void>()
	const { layer, closeAll, sessionClient } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			machineStatus: () => {
				meanwhile()
				return { services: [], machine: null, working: false }
			},
			wrapSessionClient: (client) => ({
				forSession: (id) => {
					const stub = client.forSession(id)
					return {
						...stub,
						countPendingInputs: () =>
							stub
								.countPendingInputs()
								.pipe(Effect.tap(() => Effect.sync(() => afterTurn.resolve()))),
					}
				},
			}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const atMs = yield* Clock.currentTimeMillis
				const answers: Array<unknown> = []
				for (const starts of ["waiting", "scheduled", "answered"]) {
					const { id } = yield* createIdleSession(fetch)
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path: `/v1/sessions/${id}${path}`,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}).pipe(Effect.flatMap((response) => Effect.promise(() => response.json())))
					const content = [{ type: "text", text: "one" }]
					afterTurn = Promise.withResolvers<void>()
					yield* call("POST", "/events", { events: [{ type: "user.message", content }] })
					yield* waitForSession(fetch, id, ({ status, turn }) => status === "idle" && turn === 1)
					// The session looks for waiting messages once more after a turn, and would start this one itself.
					yield* Effect.promise(() => afterTurn.promise)
					const { store } = sessionClient.controllerFor(id)
					store.scheduleUserMessage({
						inputId: "evt_next",
						text: "two",
						images: [],
						eventPayload: { type: "user.message", content },
						scheduledFor: atMs,
						maxScheduled: 1,
						atMs,
					})
					const release = () => store.releaseScheduledInput("evt_next", atMs)
					const claim = () => store.drainPendingInputs({ runId: "run_next" })
					if (starts !== "scheduled") {
						release()
					}
					if (starts === "answered") {
						claim()
						store.applyAction({ type: "pause_for_action", callIds: ["call"] })
					}
					meanwhile = () => {
						if (starts === "answered") {
							store.applyAction({ type: "resume_action", callId: "call" })
							return
						}
						if (starts === "scheduled") {
							release()
						}
						claim()
					}
					const { settled } = yield* call("GET", "").pipe(
						Effect.flatMap(Schema.decodeUnknownEffect(Schema.toCodecJson(Read))),
					)
					meanwhile = () => {}
					answers.push([starts, settled, store.getState().status, store.getState().turn])
				}
				expect(answers).toEqual([
					["waiting", false, "running", 2],
					["scheduled", false, "running", 2],
					["answered", false, "running", 2],
				])
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 20_000)
