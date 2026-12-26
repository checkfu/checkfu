import * as Clock from "effect/Clock"
import { DEFAULT_WORKSPACE_ID, SessionId } from "@checkfu/sdk/Schemas"
import type { SessionTurnTrace } from "@checkfu/sdk/Traces"
import * as Digest from "effect/crypto/Digest"
import { vi } from "vitest"
import { deliverTrace } from "../src/Session/TraceOutbox.ts"
import type { AssistantMessage, Api, Model, TranscriptContext } from "@earendil-works/pi-ai"
import { createPiTestRegistry, extractLastUserText } from "@checkfu/pi/testing/pi"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Latch from "effect/Latch"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { Metrics, makeMetrics } from "../src/Metrics.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface Run {
	readonly type: string
	readonly id: string
	readonly session_id: string
	readonly turn: number
	readonly status: string
	readonly stop_reason: { readonly type: string } | null
	readonly text: string | null
	readonly usage: { readonly input_tokens: number; readonly output_tokens: number } | null
	readonly tool_calls: ReadonlyArray<{
		readonly id: string
		readonly type: string
		readonly name: string
		readonly is_error: boolean | null
	}>
	readonly tool_call_count: number
	readonly error: { readonly type: string; readonly message: string } | null
	readonly first_event_seq: number | null
	readonly last_event_seq: number | null
	readonly started_at: string | null
	readonly completed_at: string | null
	readonly output: unknown
	readonly output_grade: {
		readonly status: string
		readonly attempts: number
		readonly errors: ReadonlyArray<string>
	} | null
}

type ApiFetch = Parameters<typeof sendRequest>[0]

const createRun = (
	apiFetch: ApiFetch,
	sessionId: string,
	body: {
		readonly prompt: string
		readonly wait?: boolean
		readonly timeout_ms?: number
		readonly while_running?: "queue" | "steer"
		readonly output_schema?: unknown
		readonly output_schema_retries?: number
	},
	idempotencyKey?: string,
) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method: "POST",
			path: `/v1/sessions/${sessionId}/runs`,
			headers: {
				...AUTH_HEADERS,
				...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
			},
			body,
		})
		expect(res.status).toBe(201)
		return (yield* Effect.promise(() => res.json())) as Run
	})

const getJson = <A>(apiFetch: ApiFetch, path: string) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS })
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
	})

const getRun = (apiFetch: ApiFetch, sessionId: string, runId: string) =>
	Effect.map(getJson<Run>(apiFetch, `/v1/sessions/${sessionId}/runs/${runId}`), ({ body }) => body)

const registryWithLookup = () => {
	const registry = createPiTestRegistry()
	registry.install({
		name: "probe",
		tools: [
			{
				name: "lookup",
				description: "Look a key up.",
				parameters: { type: "object", properties: { key: { type: "string" } } },
				replay: "safe",
				execute: () => Promise.resolve({ output: [{ type: "text", text: "found" }] }),
			},
		],
	})
	return registry
}

const callLookup = (model: Model<Api>): AssistantMessage => ({
	...makeAssistantReply(model, null, "", 3, 2),
	content: [{ type: "toolCall" as const, id: "call-1", name: "lookup", arguments: { key: "a" } }],
	stopReason: "toolUse",
})

const toolResultCount = (context: TranscriptContext): number =>
	context.messages.filter((message) => message.role === "toolResult").length

describe("Session runs", () => {
	it("exports the same paged archived trace as GET on delivery and retry", async () => {
		const { layer, closeAll, sessionClient, tenantClient } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const { id } = yield* createIdleSession(apiFetch)
					const store = sessionClient.storeFor(id)
					const tenant = tenantClient.storeFor(DEFAULT_WORKSPACE_ID)
					const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
					yield* Effect.promise(async () => {
						for (const turn of [1, 2]) {
							await store.submitUserInput({
								runId: `run_${turn}`,
								inputId: `in_${turn}`,
								text: "ask",
								images: [],
								maxPending: 8,
								eventPayload: {
									type: "user.message",
									traceparent,
									content: [{ type: "text", text: "ask" }],
								},
							})
							if (store.getState().turn !== turn) {
								store.drainPendingInputs({ runId: `run_${turn}` })
							}
							const append = (type: string, fields: Record<string, string> = {}) =>
								store.appendEvent({
									eventId: `${type}_${turn}`,
									turn,
									type,
									payload: { type, turn, ...fields },
								})
							await append("session.status_running")
							await append("agent.thinking", { thinking: "private" })
							if (turn === 1) {
								for (let i = 0; i < 201; i++) {
									const request_id = `req_${i}`
									store.beginModelRequest({
										request_id,
										turn,
										provider: "openai",
										model: "openai/gpt-4o-mini",
									})
									store.settleModelRequest({
										request_id,
										status: "settled",
										input_tokens: i,
										output_tokens: 5,
										total_tokens: i + 5,
										cost_micro_usd: 10,
										priced: true,
									})
								}
								await append("agent.tool_use", { tool_use_id: "call", name: "bash" })
								await append("agent.tool_result", { tool_use_id: "call" })
							}
							store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
							await store.appendEvent({
								eventId: `idle_${turn}`,
								turn,
								type: "session.status_idle",
								payload: { type: "session.status_idle", turn, stop_reason: { type: "end_turn" } },
							})
						}
						expect(await store.archiveTurns(0)).toBe(4)
						for (;;) {
							const batch = await store.flushTenantOutbox(() => Promise.resolve())
							if (batch.attempted === 0) {
								break
							}
						}
					})
					const reads = vi.spyOn(sessionClient.spilloverObjects, "get")
					const read = (turn: number) =>
						getJson<SessionTurnTrace>(apiFetch, `/v1/sessions/${id}/turns/${turn}/trace`)
					const { body, status } = yield* read(1)
					expect(status).toBe(200)
					const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans
					expect(spans).toHaveLength(203)
					expect(spans?.[0]).toMatchObject({
						traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
						parentSpanId: "00f067aa0ba902b7",
					})
					expect(spans?.[201]?.attributes).toContainEqual({
						key: "gen_ai.usage.input_tokens",
						value: { intValue: "200" },
					})
					expect(reads).toHaveBeenCalledTimes(1)
					reads.mockClear()
					expect((yield* read(2)).status).toBe(200)
					expect(reads).not.toHaveBeenCalled()
					reads.mockClear()
					const replay = yield* Effect.promise(() => store.readTurnEvents(2))
					expect(replay.find((event) => event.type === "agent.thinking")?.payloadJson).toContain(
						"private",
					)
					expect(reads).toHaveBeenCalledTimes(1)
					reads.mockClear()
					tenant.createExporter(
						DEFAULT_WORKSPACE_ID,
						"collector",
						{
							name: "Collector",
							protocol: "otlp_http_json",
							endpoint: "https://collector.example.test",
							enabled: true,
							sample_rate: 1,
						},
						"ciphertext",
						1,
					)
					store.enqueueTrace(DEFAULT_WORKSPACE_ID, id, 1, "collector")
					const run = Effect.runPromiseWith(yield* Effect.context<never>())
					const deliveries: Array<unknown> = []
					const flush = (now: number) =>
						Effect.promise(() =>
							store.flushTenantOutbox(async (item) => {
								if (item.kind !== "trace_export") {
									return
								}
								const done = await run(
									deliverTrace(
										tenantClient.service,
										store,
										item,
										(_workspace, _id, _endpoint, _sealed, json) => {
											deliveries.push(JSON.parse(json))
											return Effect.succeed(deliveries.length === 1 ? 503 : 200)
										},
									).pipe(Effect.provide(Digest.layerWebCrypto)),
								)
								if (!done) {
									throw new Error("retry")
								}
							}, now),
						)
					const now = (yield* Clock.currentTimeMillis) + 1000
					expect((yield* flush(now)).remaining).toBe(1)
					expect((yield* flush(now + 10_000)).remaining).toBe(0)
					expect(deliveries).toEqual([body, body])
					expect(reads).toHaveBeenCalledTimes(2)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("returns the settled run from a waiting create, and the same record by ID and in the list", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve(
					toolResultCount(context) === 0
						? callLookup(model)
						: makeAssistantReply(model, null, "Looked it up.", 8, 4),
				),
			{ registry: registryWithLookup },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const other = yield* createIdleSession(apiFetch)

					const run = yield* createRun(apiFetch, session.id, {
						prompt: "Look a up",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(run).toMatchObject({
						type: "session_run",
						session_id: session.id,
						turn: 1,
						status: "completed",
						stop_reason: { type: "end_turn" },
						text: "Looked it up.",
						tool_calls: [{ type: "agent.tool_use", name: "lookup", is_error: false }],
						tool_call_count: 1,
						error: null,
						first_event_seq: 1,
						output: null,
						output_grade: null,
					})
					expect(run.usage).toMatchObject({ input_tokens: 11, output_tokens: 6 })
					expect(run.last_event_seq).toBeGreaterThan(run.first_event_seq ?? 0)
					expect(run.started_at).not.toBeNull()
					expect(run.completed_at).not.toBeNull()

					expect(yield* getRun(apiFetch, session.id, run.id)).toEqual(run)
					const listed = yield* getJson<{
						readonly data: ReadonlyArray<Run>
						readonly next_page: string | null
					}>(apiFetch, `/v1/sessions/${session.id}/runs`)
					expect(listed.body).toEqual({ data: [run], next_page: null })

					const toolEvent = yield* getJson<{
						readonly data: ReadonlyArray<{ readonly id: string }>
					}>(apiFetch, `/v1/sessions/${session.id}/events?types=agent.tool_use`)
					expect(toolEvent.body.data.map((event) => event.id)).toEqual([run.tool_calls[0]?.id])

					// A run is addressed inside its own session only.
					for (const path of [
						`/v1/sessions/${other.id}/runs/${run.id}`,
						`/v1/sessions/${session.id}/runs/${run.id.slice(0, -1)}2`,
						`/v1/sessions/${session.id}/runs/nope`,
					]) {
						expect((yield* getJson(apiFetch, path)).status).toBe(404)
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("reports a settled run however many events its turn recorded", async () => {
		let sessionId = ""
		const world = makePiDurableTestLayer(async (model) => {
			const store = world.sessionClient.storeFor(sessionId)
			for (let i = 0; i < 260; i += 1) {
				await store.appendEvent({
					eventId: `filler_${i}`,
					turn: 1,
					type: "span.model_request_start",
					payload: { type: "span.model_request_start", model_request_start_id: `filler_${i}` },
				})
			}
			return makeAssistantReply(model, null, "After a long turn.", 8, 4)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					sessionId = session.id
					const run = yield* createRun(apiFetch, session.id, {
						prompt: "Long one",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(run.last_event_seq).toBeGreaterThan(260)
					expect(run).toMatchObject({
						status: "completed",
						stop_reason: { type: "end_turn" },
						text: "After a long turn.",
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	})

	it("serves a stored event this server no longer reads as a marked error, with the events around it", async () => {
		const world = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, "Hi", 1, 1)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const store = world.sessionClient.storeFor(session.id)
					const append = (
						eventId: string,
						type: string,
						payload: Readonly<
							Record<
								string,
								string | ReadonlyArray<{ readonly type: "text"; readonly text: string }>
							>
						>,
					) =>
						Effect.promise(() =>
							store.appendEvent({ eventId, turn: 1, type, payload: { type, ...payload } }),
						)
					yield* append("before", "agent.message", { content: [{ type: "text", text: "a" }] })
					yield* append("old_shape", "agent.custom_tool_use", {
						tool_use_id: "tu_1",
						name: "lookup",
						input: "no longer a JSON object",
					})
					yield* append("after", "agent.message", { content: [{ type: "text", text: "b" }] })
					const listed = yield* getJson<{
						readonly data: ReadonlyArray<{
							readonly type: string
							readonly content?: ReadonlyArray<{ readonly text: string }>
							readonly error?: { readonly type: string; readonly message: string }
						}>
					}>(apiFetch, `/v1/sessions/${session.id}/events`)
					expect(listed.status).toBe(200)
					const tail = listed.body.data.slice(-3)
					expect(tail.map((event) => event.type)).toEqual([
						"agent.message",
						"session.error",
						"agent.message",
					])
					expect(tail[1]?.error).toMatchObject({
						type: "unreadable_event",
						retry_status: { type: "retrying" },
					})
					expect(tail[1]?.error?.message).toContain("agent.custom_tool_use")
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	})

	it("returns the same settled run when a waiting create is repeated with its idempotency key", async () => {
		const { layer, closeAll } = makePiDurableTestLayer((model, context) =>
			Promise.resolve(makeAssistantReply(model, null, `Re: ${extractLastUserText(context)}`, 8, 4)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const body = { prompt: "Once", wait: true, timeout_ms: 400 }
					const first = yield* createRun(apiFetch, session.id, body, "run-key-1")
					expect(first).toMatchObject({ turn: 1, status: "completed", text: "Re: Once" })
					expect(yield* createRun(apiFetch, session.id, body, "run-key-1")).toEqual(first)
					const session2 = yield* getJson<{ readonly turn: number }>(
						apiFetch,
						`/v1/sessions/${session.id}`,
					)
					expect(session2.body.turn).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("refuses a repeated idempotency key with a different prompt and adds no message", async () => {
		const { layer, closeAll } = makePiDurableTestLayer((model, context) =>
			Promise.resolve(makeAssistantReply(model, null, `Re: ${extractLastUserText(context)}`, 8, 4)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const first = yield* createRun(
						apiFetch,
						session.id,
						{ prompt: "idem a", wait: true, timeout_ms: 400 },
						"run-key-2",
					)
					expect(first).toMatchObject({ turn: 1, status: "completed", text: "Re: idem a" })
					const again = yield* createRun(
						apiFetch,
						session.id,
						{ prompt: "idem a", wait: false },
						"run-key-2",
					)
					expect(again.id).toBe(first.id)
					for (const body of [
						{ prompt: "idem b" },
						{ prompt: "idem a", while_running: "steer" as const },
						{ prompt: "idem a", output_schema: { type: "object" } },
						{ prompt: "idem a", verify: { command: "true" } },
						{ prompt: "idem a", model_spend_limit_micro_usd: 1_000_000 },
					]) {
						const res = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/runs`,
							headers: { ...AUTH_HEADERS, "idempotency-key": "run-key-2" },
							body,
						})
						expect(res.status, JSON.stringify(body)).toBe(409)
						expect(yield* Effect.promise(() => res.json())).toMatchObject({
							error: { code: "idempotency_key_reused" },
						})
					}
					const after = yield* getJson<{ readonly turn: number }>(
						apiFetch,
						`/v1/sessions/${session.id}`,
					)
					expect(after.body.turn).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("returns a run still running when the wait times out, and a queued run for a message sent behind it", async () => {
		const released = Promise.withResolvers<void>()
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			if (text === "Hold") {
				await released.promise
			}
			return makeAssistantReply(model, null, `Re: ${text}`, 8, 4)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)

					const held = yield* createRun(apiFetch, session.id, {
						prompt: "Hold",
						wait: true,
						timeout_ms: 150,
					})
					expect(held).toMatchObject({
						turn: 1,
						status: "running",
						stop_reason: null,
						text: null,
						usage: null,
						context: null,
						completed_at: null,
					})

					const behind = yield* createRun(apiFetch, session.id, { prompt: "Next" })
					expect(behind).toMatchObject({ turn: 2, status: "queued", started_at: null })
					expect(behind.id).not.toBe(held.id)

					released.resolve()
					yield* waitForSession(
						apiFetch,
						session.id,
						(current) => current.status === "idle" && current.turn === 2,
					)
					expect(yield* getRun(apiFetch, session.id, held.id)).toMatchObject({
						status: "completed",
						text: "Re: Hold",
					})
					expect(yield* getRun(apiFetch, session.id, behind.id)).toMatchObject({
						status: "completed",
						text: "Re: Next",
					})
					const newestFirst = yield* getJson<{
						readonly data: ReadonlyArray<Run>
						readonly next_page: string | null
					}>(apiFetch, `/v1/sessions/${session.id}/runs?order=desc&limit=1`)
					expect(newestFirst.body.data.map((run) => run.id)).toEqual([behind.id])
					expect(newestFirst.body.next_page).not.toBeNull()
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			released.resolve()
			await closeAll()
		}
	})

	it("stops a queued run when its session is archived before the run starts", async () => {
		const released = Promise.withResolvers<void>()
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			if (text === "Hold") {
				await released.promise
			}
			return makeAssistantReply(model, null, `Re: ${text}`, 8, 4)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const held = yield* createRun(apiFetch, session.id, { prompt: "Hold" })
					const waiting = yield* Effect.forkChild(
						createRun(apiFetch, session.id, { prompt: "Next", wait: true, timeout_ms: 60_000 }),
					)
					yield* getJson<{ readonly data: ReadonlyArray<Run> }>(
						apiFetch,
						`/v1/sessions/${session.id}/runs`,
					).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: ({ body }) => body.data.length === 2,
						}),
					)
					const archived = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archived.status).toBe(200)
					released.resolve()

					const behind = yield* Fiber.join(waiting).pipe(Effect.timeout("3 seconds"))
					expect(behind).toMatchObject({
						turn: 2,
						status: "stopped",
						stop_reason: null,
						started_at: null,
					})
					expect(behind.completed_at).not.toBeNull()
					expect(yield* getRun(apiFetch, session.id, behind.id)).toEqual(behind)
					const listed = yield* getJson<{ readonly data: ReadonlyArray<Run> }>(
						apiFetch,
						`/v1/sessions/${session.id}/runs`,
					)
					expect(listed.body.data.map((run) => [run.id, run.status])).toEqual([
						[held.id, "stopped"],
						[behind.id, "stopped"],
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			released.resolve()
			await closeAll()
		}
	})

	it("stops the runs a fork copies before they end", async () => {
		const released = Promise.withResolvers<void>()
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			if (text === "Hold") {
				await released.promise
			}
			return makeAssistantReply(model, null, `Re: ${text}`, 8, 4)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* createRun(apiFetch, session.id, {
						prompt: "First",
						wait: true,
						timeout_ms: 10_000,
					})
					yield* createRun(apiFetch, session.id, { prompt: "Hold" })
					yield* createRun(apiFetch, session.id, { prompt: "Next" })
					const forkRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/fork`,
						headers: AUTH_HEADERS,
						body: {},
					})
					expect(forkRes.status).toBe(201)
					const fork = (yield* Effect.promise(() => forkRes.json())) as { readonly id: string }
					released.resolve()

					const runsOf = (sessionId: string) =>
						Effect.map(
							getJson<{ readonly data: ReadonlyArray<Run> }>(
								apiFetch,
								`/v1/sessions/${sessionId}/runs`,
							),
							({ body }) => body.data.map((run) => [run.turn, run.status]),
						)
					expect(yield* runsOf(fork.id)).toEqual([
						[1, "completed"],
						[2, "stopped"],
						[3, "stopped"],
					])
					const next = yield* createRun(apiFetch, fork.id, {
						prompt: "In the fork",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(next).toMatchObject({ turn: 4, status: "completed", text: "Re: In the fork" })
					expect(yield* runsOf(fork.id)).toEqual([
						[1, "completed"],
						[2, "stopped"],
						[3, "stopped"],
						[4, "completed"],
					])
					yield* waitForSession(
						apiFetch,
						session.id,
						(current) => current.status === "idle" && current.turn === 3,
					)
					expect(yield* runsOf(session.id)).toEqual([
						[1, "completed"],
						[2, "completed"],
						[3, "completed"],
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			released.resolve()
			await closeAll()
		}
	})

	it("queues a message sent while a turn runs, and steers the turn only when the message asks to", async () => {
		const released = Promise.withResolvers<void>()
		const steered: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				const text = extractLastUserText(context)
				if (text === "Hold") {
					await released.promise
				}
				return makeAssistantReply(model, null, `Re: ${text}`, 8, 4)
			},
			{
				steer: (text) => {
					steered.push(text)
					return "steered"
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const send = (text: string, whileRunning?: "queue" | "steer") =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/sessions/${session.id}/events`,
								headers: AUTH_HEADERS,
								body: {
									events: [
										{
											type: "user.message",
											content: [{ type: "text", text }],
											...(whileRunning === undefined ? {} : { while_running: whileRunning }),
										},
									],
								},
							})
							expect(res.status).toBe(200)
							const body = (yield* Effect.promise(() => res.json())) as {
								readonly data: ReadonlyArray<{ readonly turn: number }>
							}
							return body.data[0]?.turn
						})

					// An idle session starts a turn whatever the message asks.
					expect(yield* send("Hold", "steer")).toBe(1)
					expect(yield* send("By default")).toBe(2)
					expect(yield* send("Asked to queue", "queue")).toBe(2)
					expect(steered).toEqual([])
					expect(yield* send("Asked to steer", "steer")).toBe(1)
					expect(steered).toEqual(["Asked to steer"])

					const joined = yield* createRun(apiFetch, session.id, {
						prompt: "A run that steers",
						while_running: "steer",
					})
					expect(joined).toMatchObject({ turn: 1, status: "running" })
					const behind = yield* createRun(apiFetch, session.id, { prompt: "A run that queues" })
					expect(behind).toMatchObject({ turn: 2, status: "queued" })
					expect(steered).toEqual(["Asked to steer", "A run that steers"])

					released.resolve()
					yield* waitForSession(
						apiFetch,
						session.id,
						(current) => current.status === "idle" && current.turn === 2,
					)
					expect(yield* getRun(apiFetch, session.id, joined.id)).toMatchObject({
						turn: 1,
						status: "completed",
						text: "Re: Hold",
					})
					expect(yield* getRun(apiFetch, session.id, behind.id)).toMatchObject({
						turn: 2,
						status: "completed",
						text: "Re: By default\nAsked to queue\nA run that queues",
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			released.resolve()
			await closeAll()
		}
	})

	it("seals exporter headers, validates destinations and reports a test delivery without revealing credentials", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: api } = yield* makeApiHandler
					const path = "/v1/otel_exporters"
					const create = (
						endpoint: string,
						headers: Record<string, string>,
						protocol = "otlp_http_json",
					) =>
						sendRequest(api, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body: {
								name: "collector",
								protocol,
								sample_rate: 1,
								enabled: true,
								endpoint,
								headers,
							},
						})
					const url = "https://collector.example.com/v1/traces"
					expect((yield* create("https://127.0.0.1", {})).status).toBe(400)
					for (const [name, value, message] of [
						["Host", "private", 'The header "Host" is not allowed. Use Authorization, Api-Key or'],
						["X-Forwarded-For", "private", 'The header "X-Forwarded-For" is not allowed.'],
						["X-Api-Key", "a\nb", 'The value of the header "X-Api-Key" must be printable ASCII.'],
					] as const) {
						const refused = yield* create(url, { [name]: value })
						const text = yield* Effect.promise(() => refused.text())
						expect(refused.status).toBe(400)
						expect(text).toContain(JSON.stringify(message).slice(1, -1))
						expect(text).not.toContain("private")
					}
					const twice = yield* create(url, { "X-Team": "one", "x-team": "two" })
					expect(yield* Effect.promise(() => twice.text())).toContain("is given twice.")
					const response = yield* create(url, { authorization: "Bearer private-key" })
					expect(response.status).toBe(201)
					const resource = (yield* Effect.promise(() => response.json())) as { id: string }
					expect(JSON.stringify(resource)).not.toContain("private-key")
					expect(resource).not.toHaveProperty("headers")
					const target = path + "/" + resource.id
					expect((yield* getJson(api, target)).body).toEqual(resource)
					expect((yield* getJson(api, path)).body).toEqual({ data: [resource] })
					const probe = yield* sendRequest(api, {
						method: "POST",
						path: target + "/test",
						headers: AUTH_HEADERS,
					})
					expect(probe.status).toBe(200)
					expect((yield* getJson(api, target)).body).toMatchObject({
						last_delivery: { status: "delivered", http_status: 200 },
					})
					expect(
						(yield* sendRequest(api, { method: "DELETE", path: target, headers: AUTH_HEADERS }))
							.status,
					).toBe(200)
					expect((yield* getJson(api, target)).status).toBe(404)
					const statuses = yield* Effect.forEach(Array.from({ length: 21 }), () =>
						Effect.map(create(url, {}, "otlp_http_protobuf"), ({ status }) => status),
					)
					expect(statuses).toEqual([...Array.from({ length: 20 }, () => 201), 409])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
	it("scores structured output and event goals once per settled run", async () => {
		const { layer, closeAll } = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, '{"items":[{"ok":true}]}', 3, 2)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: api } = yield* makeApiHandler
					const session = yield* createIdleSession(api)
					const stub = (yield* SessionClient).forSession(session.id)
					const agent_id = (yield* stub.getSnapshot())?.meta.agentId
					const add = (name: string, matcher: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(api, {
								method: "POST",
								path: "/v1/goals",
								headers: AUTH_HEADERS,
								body: { agent_id, name, matcher },
							})
							expect(response.status).toBe(201)
							return (yield* Effect.promise(() => response.json())) as { id: string }
						})
					const output = yield* add("Accepted", {
						type: "output",
						path: ["items", "0", "ok"],
						value: true,
					})
					const event = yield* add("Asked", { type: "event", event_type: "user.message" })
					const list = yield* getJson<{ data: ReadonlyArray<unknown> }>(api, "/v1/goals")
					expect(list.body.data).toHaveLength(2)
					yield* createRun(api, session.id, {
						prompt: "Check",
						wait: true,
						output_schema: { type: "object" },
					})
					yield* createRun(api, session.id, { prompt: "Repeat without schema", wait: true })
					yield* stub.flushTenantOutbox()
					const rate = (id: string) => getJson(api, `/v1/goals/${id}/rate`)
					expect((yield* rate(output.id)).body).toMatchObject({
						data: [{ agent_version: 1, runs: 2, hits: 1, rate: 0.5 }],
					})
					expect((yield* rate(event.id)).body).toMatchObject({
						data: [{ agent_version: 1, runs: 2, hits: 2, rate: 1 }],
					})

					// A case of an eval set runs the same agent version on the same day.
					const post = <A>(path: string, body: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(api, {
								method: "POST",
								path,
								headers: AUTH_HEADERS,
								body,
							})
							expect(response.status).toBe(201)
							return (yield* Effect.promise(() => response.json())) as A
						})
					const set = yield* post<{ id: string }>("/v1/eval_sets", {
						name: "Questions",
						cases: [{ id: "one", input: "Check", expected: "true" }],
						graders: [{ type: "contains" }],
					})
					const tested = yield* post<{ id: string }>("/v1/eval_runs", {
						eval_set_id: set.id,
						agent_id,
					})
					const caseSession = yield* Effect.gen(function* () {
						const { body } = yield* getJson<{
							status: string
							results: ReadonlyArray<{ session_id: string }>
						}>(api, `/v1/eval_runs/${tested.id}`)
						expect(body.status).toBe("completed")
						return body.results[0]?.session_id ?? ""
					}).pipe(
						Effect.catchDefect(() => Effect.fail("running" as const)),
						Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
					)
					yield* (yield* SessionClient).forSession(SessionId.make(caseSession)).flushTenantOutbox()
					expect((yield* getJson(api, `/v1/runs?agent_id=${agent_id}`)).body).toMatchObject({
						data: expect.arrayContaining([expect.objectContaining({ session_id: caseSession })]),
					})
					expect((yield* rate(event.id)).body).toMatchObject({
						data: [{ agent_version: 1, runs: 2, hits: 2, rate: 1 }],
					})

					expect(
						(yield* sendRequest(api, {
							method: "DELETE",
							path: `/v1/goals/${event.id}`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)
					expect((yield* rate(event.id)).status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
	it("measures goals on a run made with one request, whose session is deleted when it ends", async () => {
		const { layer, closeAll } = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, '{"ok":true}', 3, 2)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: api } = yield* makeApiHandler
					const session = yield* createIdleSession(api)
					const agent_id = (yield* (yield* SessionClient).forSession(session.id).getSnapshot())
						?.meta.agentId
					const goals = yield* Effect.forEach(
						[
							{ type: "output", path: ["ok"], value: true },
							{ type: "event", event_type: "agent.message" },
						],
						(matcher) =>
							Effect.gen(function* () {
								const response = yield* sendRequest(api, {
									method: "POST",
									path: "/v1/goals",
									headers: AUTH_HEADERS,
									body: { agent_id, name: matcher.type, matcher },
								})
								expect(response.status).toBe(201)
								return (yield* Effect.promise(() => response.json())) as { id: string }
							}),
					)
					const run = yield* sendRequest(api, {
						method: "POST",
						path: "/v1/runs",
						headers: AUTH_HEADERS,
						body: { agent: agent_id, prompt: "Check", output_schema: { type: "object" } },
					})
					expect(yield* Effect.promise(() => run.json())).toMatchObject({
						status: "completed",
						output: { ok: true },
					})
					for (const { id } of goals) {
						expect((yield* getJson(api, `/v1/goals/${id}/rate`)).body).toMatchObject({
							data: [{ runs: 1, hits: 1, rate: 1 }],
						})
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
	it("measures goals on a run whose session is deleted while its records wait for a slow workspace", async () => {
		const { layer, closeAll, sessionClient } = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, '{"ok":true}', 3, 2)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: api } = yield* makeApiHandler
					const session = yield* createIdleSession(api)
					const stub = (yield* SessionClient).forSession(session.id)
					const agent_id = (yield* stub.getSnapshot())?.meta.agentId
					const goals = yield* Effect.forEach(
						[
							{ type: "output", path: ["ok"], value: true },
							{ type: "event", event_type: "agent.message" },
						],
						(matcher) =>
							Effect.gen(function* () {
								const response = yield* sendRequest(api, {
									method: "POST",
									path: "/v1/goals",
									headers: AUTH_HEADERS,
									body: { agent_id, name: matcher.type, matcher },
								})
								expect(response.status).toBe(201)
								return (yield* Effect.promise(() => response.json())) as { id: string }
							}),
					)
					for (let i = 0; i < 7; i++) {
						sessionClient.storeFor(session.id).enqueueUsageSettlement({
							requestId: `req_slow_${i}`,
							model: "openai/gpt-4o-mini",
							inputTokens: 1,
							outputTokens: 1,
							costMicroUsd: 1,
							settledAt: 1,
						})
					}
					yield* createRun(api, session.id, {
						prompt: "Check",
						wait: true,
						output_schema: { type: "object" },
					})
					const tenants = yield* TenantClient
					const answers = yield* Latch.make(false)
					const forTenant = tenants.forTenant
					const slow = vi.spyOn(tenants, "forTenant").mockImplementation((workspace) => {
						const tenant = forTenant(workspace)
						return {
							...tenant,
							recordUsageSettlement: (row) =>
								answers.await.pipe(Effect.andThen(tenant.recordUsageSettlement(row))),
						}
					})
					const delivering = yield* Effect.forkChild(stub.flushTenantOutbox(), {
						startImmediately: true,
					})
					const deleted = yield* sendRequest(api, {
						method: "DELETE",
						path: `/v1/sessions/${session.id}`,
						headers: AUTH_HEADERS,
					})
					expect(deleted.status).toBe(200)
					expect(slow).toHaveBeenCalled()
					yield* answers.open
					yield* Fiber.join(delivering)
					for (const { id } of goals) {
						expect((yield* getJson(api, `/v1/goals/${id}/rate`)).body).toMatchObject({
							data: [{ runs: 1, hits: 1, rate: 1 }],
						})
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
	it("checks a run's reply against its output schema, corrects it once, and returns the parsed value", async () => {
		const schema = {
			type: "object",
			properties: { answer: { type: "number" } },
			required: ["answer"],
		}
		const prompts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			prompts.push(extractLastUserText(context))
			return Promise.resolve(
				makeAssistantReply(
					model,
					null,
					prompts.length === 1 ? "Forty-two." : '{"answer":42}',
					5,
					3,
				),
			)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					for (const body of [
						{ prompt: "Six times seven?", output_schema: { $ref: "#/missing" } },
						{ prompt: "Six times seven?", output_schema: schema, while_running: "steer" },
						{ prompt: "Six times seven?", output_schema: schema, output_schema_retries: 6 },
					]) {
						const refused = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/runs`,
							headers: AUTH_HEADERS,
							body,
						})
						expect(refused.status).toBe(400)
					}

					const run = yield* createRun(apiFetch, session.id, {
						prompt: "Six times seven?",
						wait: true,
						timeout_ms: 10_000,
						output_schema: schema,
						output_schema_retries: 1,
					})
					expect(run).toMatchObject({
						status: "completed",
						text: '{"answer":42}',
						output: { answer: 42 },
						output_grade: { status: "valid", attempts: 2, errors: [] },
					})
					expect(prompts).toHaveLength(2)
					expect(prompts[0]).toContain(JSON.stringify(schema))
					expect(prompts[1]).toContain("The reply is not valid JSON.")
					expect(yield* getRun(apiFetch, session.id, run.id)).toEqual(run)

					const plain = yield* createRun(apiFetch, session.id, {
						prompt: "And now in words?",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(plain).toMatchObject({ status: "completed", output: null, output_grade: null })
					expect(prompts).toHaveLength(3)
					expect(prompts[2]).toBe("And now in words?")

					const unmatched = yield* createRun(apiFetch, session.id, {
						prompt: "And as text?",
						wait: true,
						timeout_ms: 10_000,
						output_schema: { type: "string" },
						output_schema_retries: 0,
					})
					expect(unmatched.output_grade?.status).toBe("invalid")
					const {
						body: { data: ended },
					} = yield* getJson<{
						readonly data: ReadonlyArray<object>
					}>(apiFetch, `/v1/sessions/${session.id}/events?types=session.status_idle`)
					expect(ended).toHaveLength(3)
					expect(ended[0]).toMatchObject({ output_grade: run.output_grade })
					expect(ended[1]).not.toHaveProperty("output_grade")
					expect(ended[2]).toMatchObject({ output_grade: unmatched.output_grade })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Turn timing metrics", () => {
	it("writes the first token and the first tool call once for a turn with a tool call, and only the first token for a turn without one", async () => {
		const points: Array<ReadonlyArray<string>> = []
		const metrics = makeMetrics((point) =>
			Effect.sync(() => void points.push((point.blobs ?? []).map(String))),
		)
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				}).then(() =>
					extractLastUserText(context).startsWith("Look") && toolResultCount(context) === 0
						? callLookup(model)
						: makeAssistantReply(model, null, "Done.", 8, 4),
				),
			{ registry: registryWithLookup },
		)
		const named = (name: string) => points.filter((blobs) => blobs[0] === name)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					yield* createRun(apiFetch, session.id, {
						prompt: "Look a up",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(named("turn_finished")).toHaveLength(1)
					expect(named("turn_first_token")).toEqual([["turn_first_token", "pi", "completed"]])
					expect(named("turn_first_tool")).toEqual([["turn_first_tool", "pi", "completed"]])

					yield* createRun(apiFetch, session.id, {
						prompt: "Hello",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(named("turn_finished")).toHaveLength(2)
					expect(named("turn_first_token")).toHaveLength(2)
					expect(named("turn_first_tool")).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(Metrics, metrics)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Runs handed to a person", () => {
	it("marks a run whose last successful call is one of the agent's handoff tools, and filters the list on it", async () => {
		const registry = () => {
			const installed = createPiTestRegistry()
			installed.install({
				name: "probe",
				tools: ["lookup", "escalate"].map((name) => ({
					name,
					description: `${name} a key.`,
					parameters: { type: "object", properties: { key: { type: "string" } } },
					replay: "safe" as const,
					execute: () => Promise.resolve({ output: [{ type: "text" as const, text: "done" }] }),
				})),
			})
			return installed
		}
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				const text = extractLastUserText(context)
				const tool = text.startsWith("Escalate") ? "escalate" : "lookup"
				return Promise.resolve(
					toolResultCount(context) === 0 && !text.startsWith("Answer")
						? {
								...makeAssistantReply(model, null, "", 3, 2),
								content: [
									{ type: "toolCall" as const, id: "call-1", name: tool, arguments: { key: "a" } },
								],
								stopReason: "toolUse" as const,
							}
						: makeAssistantReply(model, null, "Done.", 8, 4),
				)
			},
			{ registry },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const post = <A>(path: string, body: unknown) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(response) => Effect.promise(() => response.json() as Promise<A>),
						)
					const agent = yield* post<{ readonly id: string; readonly handoff_tools: unknown }>(
						"/v1/agents",
						{
							name: "Agent",
							model: "gpt-4o-mini",
							tools: ["lookup", "escalate"].map((name) => ({
								type: "custom",
								name,
								description: `${name} a key.`,
								input_schema: { type: "object", properties: { key: { type: "string" } } },
							})),
							handoff_tools: ["escalate"],
						},
					)
					expect(agent.handoff_tools).toEqual(["escalate"])
					const env = yield* post<{ readonly id: string }>("/v1/environments", { name: "Env" })
					const session = yield* post<{ readonly id: string }>("/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
					})

					const escalated = yield* createRun(apiFetch, session.id, {
						prompt: "Escalate a",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(escalated).toMatchObject({ status: "completed", handed_off: true })
					const looked = yield* createRun(apiFetch, session.id, {
						prompt: "Look a up",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(looked).toMatchObject({ status: "completed", handed_off: false })
					const answered = yield* createRun(apiFetch, session.id, {
						prompt: "Answer now",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(answered).toMatchObject({ status: "completed", handed_off: false })

					const list = (query: string) =>
						Effect.map(
							getJson<{ readonly data: ReadonlyArray<Run & { readonly handed_off: boolean }> }>(
								apiFetch,
								`/v1/sessions/${session.id}/runs${query}`,
							),
							({ body }) => body.data.map(({ id, handed_off }) => ({ id, handed_off })),
						)
					expect(yield* list("")).toEqual([
						{ id: escalated.id, handed_off: true },
						{ id: looked.id, handed_off: false },
						{ id: answered.id, handed_off: false },
					])
					expect(yield* list("?handed_off=true")).toEqual([{ id: escalated.id, handed_off: true }])
					expect(yield* list("?handed_off=false&limit=1")).toEqual([
						{ id: looked.id, handed_off: false },
					])
					expect(yield* list("?handed_off=false&order=desc")).toEqual([
						{ id: answered.id, handed_off: false },
						{ id: looked.id, handed_off: false },
					])

					// The workspace's runs list carries the mark too, and filters on it.
					yield* (yield* SessionClient).forSession(session.id).flushTenantOutbox()
					const indexed = (query: string) =>
						Effect.map(
							getJson<{
								readonly data: ReadonlyArray<{ readonly id: string; readonly handed_off: boolean }>
							}>(apiFetch, `/v1/runs?session_id=${session.id}${query}`),
							({ body }) => body.data.map(({ id, handed_off }) => ({ id, handed_off })),
						)
					expect(yield* indexed("")).toEqual([
						{ id: answered.id, handed_off: false },
						{ id: looked.id, handed_off: false },
						{ id: escalated.id, handed_off: true },
					])
					expect(yield* indexed("&handed_off=true")).toEqual([
						{ id: escalated.id, handed_off: true },
					])
					expect((yield* indexed("&handed_off=false")).map(({ id }) => id)).toEqual([
						answered.id,
						looked.id,
					])

					const updated = yield* post<{
						readonly version: number
						readonly handoff_tools: unknown
					}>(`/v1/agents/${agent.id}`, { version: 1, handoff_tools: ["lookup", "escalate"] })
					expect(updated).toMatchObject({ version: 2, handoff_tools: ["lookup", "escalate"] })
					const same = yield* post<{ readonly version: number }>(`/v1/agents/${agent.id}`, {
						version: 2,
						handoff_tools: ["lookup", "escalate"],
					})
					expect(same.version).toBe(2)

					// A name none of the agent's tools could carry is refused, naming it.
					const refused = (body: unknown) =>
						Effect.flatMap(
							sendRequest(apiFetch, {
								method: "POST",
								path: "/v1/agents",
								headers: AUTH_HEADERS,
								body,
							}),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									message: ((await response.json()) as { error?: { message?: string } }).error
										?.message,
								})),
						)
					expect(
						yield* refused({
							name: "Typo",
							model: "gpt-4o-mini",
							handoff_tools: ["nonexistent_tool"],
						}),
					).toEqual({
						status: 400,
						message: `handoff_tools names "nonexistent_tool", which is none of this agent's tools.`,
					})
					expect(
						(yield* refused({
							name: "Custom",
							model: "gpt-4o-mini",
							tools: [
								{
									type: "custom",
									name: "page_oncall",
									description: "Page the person on call.",
									input_schema: { type: "object", properties: {} },
								},
							],
							handoff_tools: ["page_oncall"],
						})).status,
					).toBe(201)
					const renamed = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agent.id}`,
						headers: AUTH_HEADERS,
						body: { version: 2, handoff_tools: ["page_oncall"] },
					})
					expect(renamed.status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Messaging an agent", () => {
	it("answers in one call, continues the session its key holds, and says when the agent waits for an answer", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				const text = extractLastUserText(context)
				if (text === "Break") {
					return Promise.reject(new Error("401 invalid x-api-key"))
				}
				return Promise.resolve(
					text.startsWith("Look") && toolResultCount(context) === 0
						? {
								...makeAssistantReply(model, null, "", 3, 2),
								content: [
									{
										type: "toolCall" as const,
										id: "call-1",
										name: "lookup_order",
										arguments: { key: "a" },
									},
								],
								stopReason: "toolUse" as const,
							}
						: makeAssistantReply(model, null, `Reply to ${text}`, 8, 4),
				)
			},
			{ mcpTools: [] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const post = <A>(path: string, body: unknown) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as A,
								})),
						)
					const agent = yield* post<{ readonly id: string }>("/v1/agents", {
						name: "Agent",
						model: "gpt-4o-mini",
						tools: [
							{
								type: "custom",
								name: "lookup_order",
								description: "Look a key up.",
								input_schema: { type: "object", properties: { key: { type: "string" } } },
							},
						],
					})
					type Answer = {
						readonly type: string
						readonly session_id: string
						readonly run_id: string
						readonly status: string
						readonly text: string | null
					}
					const message = (body: unknown) =>
						post<Answer>(`/v1/agents/${agent.body.id}/message`, body)

					const first = yield* message({ input: "Hello", key: "thread-1" })
					expect(first.status).toBe(200)
					expect(first.body).toMatchObject({
						type: "agent_message",
						status: "completed",
						text: "Reply to Hello",
						stop_reason: null,
					})
					const second = yield* message({ input: "Again", key: "thread-1" })
					expect(second.body).toMatchObject({
						session_id: first.body.session_id,
						status: "completed",
						text: "Reply to Again",
					})
					expect(second.body.run_id).not.toBe(first.body.run_id)
					const other = yield* message({ input: "Hello" })
					expect(other.body.session_id).not.toBe(first.body.session_id)
					expect((yield* message({ input: "Break" })).body).toMatchObject({
						status: "failed",
						text: null,
						error: {
							type: "model_authentication_error",
							message: expect.stringContaining("invalid x-api-key"),
						},
						warning: null,
					})

					const actors: Array<string | null> = []
					for (const actor of ["alice", "bob", undefined]) {
						const { body } = yield* message({ input: "Hi", key: "shared", actor })
						const run = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${body.session_id}/runs/${body.run_id}`,
							headers: AUTH_HEADERS,
						})
						actors.push(
							((yield* Effect.promise(() => run.json())) as { readonly actor: string | null })
								.actor,
						)
					}
					expect(actors).toEqual(["alice", "bob", null])
					expect((yield* message({ input: "Hi", key: "shared", actor: "" })).status).toBe(400)

					const waiting = yield* message({
						input: "Look a up",
						key: "thread-2",
						timeout_ms: 10_000,
					})
					expect(waiting.body).toMatchObject({ status: "requires_action", text: null })

					const stranger = yield* post<{ readonly id: string }>("/v1/agents", {
						name: "Other",
						model: "gpt-4o-mini",
					})
					expect(
						(yield* post(`/v1/agents/${stranger.body.id}/message`, {
							input: "Hi",
							key: "thread-1",
						})).status,
					).toBe(409)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("sends a message once for an Idempotency-Key, in a new conversation and in one a key holds", async () => {
		const prompts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			prompts.push(extractLastUserText(context))
			await new Promise((resolve) => {
				setTimeout(resolve, 50)
			})
			return makeAssistantReply(model, null, `answer ${prompts.length}`, 8, 4)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const post = <A>(path: string, body: unknown, idempotencyKey?: string) =>
						Effect.flatMap(
							sendRequest(apiFetch, {
								method: "POST",
								path,
								headers: {
									...AUTH_HEADERS,
									...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
								},
								body,
							}),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as A,
								})),
						)
					const startAgent = Effect.map(
						post<{ readonly id: string }>("/v1/agents", { name: "Agent", model: "gpt-4o-mini" }),
						({ body }) => body.id,
					)
					const agent = yield* startAgent
					const message = (body: unknown, idempotencyKey?: string, to = agent) =>
						post<{ readonly session_id: string; readonly run_id: string; readonly text: string }>(
							`/v1/agents/${to}/message`,
							body,
							idempotencyKey,
						)
					const refused = { status: 409, body: { error: { code: "idempotency_key_reused" } } }

					const [first, during] = yield* Effect.all(
						[message({ input: "Once" }, "m1"), message({ input: "Once" }, "m1")],
						{ concurrency: 2 },
					)
					expect(first).toMatchObject({ status: 200, body: { text: "answer 1" } })
					expect(during).toEqual(first)
					expect(yield* message({ input: "Once" }, "m1")).toEqual(first)
					expect(yield* message({ input: "Other" }, "m1")).toMatchObject(refused)
					expect(yield* message({ input: "Once" }, "m1", yield* startAgent)).toMatchObject(refused)
					expect(prompts).toHaveLength(1)

					const thread = { input: "Hello", key: "thread" }
					const unread = yield* message({ ...thread, wait: false }, "m2")
					const read = yield* message(thread, "m2")
					expect(read.body).toMatchObject({ run_id: unread.body.run_id, text: "answer 2" })
					expect(yield* message({ ...thread, actor: "bob" }, "m2")).toMatchObject(refused)
					const next = yield* message(thread, "m3")
					expect(next.body).toMatchObject({
						session_id: read.body.session_id,
						text: "answer 3",
					})
					expect(next.body.run_id).not.toBe(read.body.run_id)
					expect(prompts).toHaveLength(3)

					const newWork = (new_work: "paused" | "allowed") =>
						post(`/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, { admission: { new_work } })
					yield* newWork("paused")
					expect((yield* message({ input: "Later" }, "m4")).status).toBeGreaterThanOrEqual(400)
					yield* newWork("allowed")
					expect((yield* message({ input: "Later" }, "m4")).body.text).toBe("answer 4")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
