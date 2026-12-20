import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it("holds a run's model requests under its own cap, counting requests in flight at their most, and leaves the next run free", async () => {
	const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	const resume = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	const world = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done", 1, 1),
		{
			beforePrepare: (turn) =>
				Effect.promise(async () => {
					entered[turn - 1]?.resolve()
					await resume[turn - 1]?.promise
				}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const session = yield* createIdleSession(fetch)
				const session_id = SessionId.make(session.id)
				const runner = yield* SessionRunner
				const sessions = yield* SessionClient
				const run = (body: unknown) =>
					sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${session_id}/runs`,
						headers: AUTH_HEADERS,
						body,
					})
				const begin = (turn: number, request_id: string, max_cost_micro_usd?: number) =>
					runner.beginModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id,
						turn,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: '{"type":"unknown"}',
						...(max_cost_micro_usd === undefined ? {} : { max_cost_micro_usd }),
					})
				const settle = (request_id: string, cost_micro_usd: number) =>
					runner.settleModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_id: "agnt_test",
						request_id,
						model: "gpt-4o-mini",
						status: "settled",
						input_tokens: 0,
						output_tokens: 0,
						total_tokens: 0,
						cost_micro_usd,
						priced: true,
					})

				expect(
					(yield* run({
						prompt: "Capped",
						model_spend_limit_micro_usd: 1000,
						while_running: "steer",
					})).status,
				).toBe(400)
				expect((yield* run({ prompt: "Capped", model_spend_limit_micro_usd: 1000 })).status).toBe(
					201,
				)
				yield* Effect.promise(() => entered[0]!.promise)

				expect(yield* begin(1, "r1", 400)).toEqual({ allowed: true })
				expect(yield* begin(1, "r2", 400)).toEqual({ allowed: true })
				// 400 + 400 in flight leaves 200: a request that may cost 400 is not sent.
				expect(yield* begin(1, "r3", 400)).toEqual({ allowed: false, reason: "budget_reached" })
				expect(yield* begin(1, "unpriced")).toEqual({
					allowed: false,
					reason: "budget_unavailable",
				})
				yield* settle("r1", 100)
				// 100 spent and 400 in flight leave 500.
				expect(yield* begin(1, "r4", 500)).toEqual({ allowed: true })
				expect(yield* begin(1, "r5", 1)).toEqual({ allowed: false, reason: "budget_reached" })
				expect((yield* sessions.forSession(session_id).getState())?.spend.turnSpendStop).toBe(
					"budget_reached",
				)
				yield* settle("r2", 300)
				yield* settle("r4", 500)
				resume[0]!.resolve()

				expect((yield* run({ prompt: "Free" })).status).toBe(201)
				yield* Effect.promise(() => entered[1]!.promise)
				// The second run has no cap of its own: a request that may cost far more than the first run's cap goes.
				expect(yield* begin(2, "s1", 1_000_000)).toEqual({ allowed: true })
				resume[1]!.resolve()
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		for (const gate of resume) {
			gate.resolve()
		}
		await world.closeAll()
	}
})

it("holds a stateless run's model requests under its spend limit as the run's cap", async () => {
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
				const runner = yield* SessionRunner
				const created = yield* sendRequest(fetch, {
					method: "POST",
					path: "/v1/agents",
					headers: AUTH_HEADERS,
					body: { name: "Capped", model: "gpt-4o-mini" },
				})
				const agent = (yield* Effect.promise(() => created.json())) as { readonly id: string }
				const running = yield* Effect.forkChild(
					sendRequest(fetch, {
						method: "POST",
						path: "/v1/runs",
						headers: AUTH_HEADERS,
						body: {
							agent: agent.id,
							prompt: "Capped",
							model_spend_limit_micro_usd: 1000,
							timeout_ms: 10_000,
						},
					}),
				)
				yield* Effect.promise(() => entered.promise)
				const firstSession = Effect.gen(function* () {
					const res = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions?agent_id=${agent.id}`,
						headers: AUTH_HEADERS,
					})
					const page = (yield* Effect.promise(() => res.json())) as {
						readonly data: ReadonlyArray<{ readonly id: string }>
					}
					return page.data[0]?.id
				})
				const listed = yield* firstSession.pipe(
					Effect.repeat({
						schedule: Schedule.spaced("5 millis"),
						times: 400,
						until: (id) => id !== undefined,
					}),
				)
				if (listed === undefined) {
					return yield* Effect.die(new Error("The stateless run's session was never listed."))
				}
				const begin = (request_id: string, max_cost_micro_usd: number) =>
					runner.beginModelUsage({
						session_id: SessionId.make(listed),
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id,
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: '{"type":"unknown"}',
						max_cost_micro_usd,
					})
				expect(yield* begin("r1", 400)).toEqual({ allowed: true })
				// 400 in flight leaves 600: a request that may cost 700 is not sent.
				expect(yield* begin("r2", 700)).toEqual({ allowed: false, reason: "budget_reached" })
				resume.resolve()
				yield* Fiber.join(running)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		resume.resolve()
		await world.closeAll()
	}
})

it("stops the next model request once a tool call's machine time crosses a blocking machine_ms budget, before the outbox drains on its own", async () => {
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
				const session_id = SessionId.make(session.id)
				const runner = yield* SessionRunner
				const created = yield* sendRequest(fetch, {
					method: "POST",
					path: "/v1/budgets",
					headers: AUTH_HEADERS,
					body: {
						name: "Machine time",
						scope_kind: "session",
						scope_resource_id: session_id,
						metric: "machine_ms",
						window_kind: "lifetime",
						hard_limit: 1000,
						action: "block",
					},
				})
				expect(created.status).toBe(201)
				yield* runner.appendAndPublish(session_id, {
					eventId: `sevt_${session_id}_tool_tu_0_1_result`,
					turn: 0,
					type: "agent.tool_result",
					payload: {
						type: "agent.tool_result",
						tool_use_id: "tu_0_1",
						content: [{ type: "text", text: "slept" }],
						is_error: false,
						machine: { started_at: "2026-01-01T00:00:00.000Z", duration_ms: 1004 },
					},
				})
				const started = yield* sendRequest(fetch, {
					method: "POST",
					path: `/v1/sessions/${session_id}/runs`,
					headers: AUTH_HEADERS,
					body: { prompt: "Again" },
				})
				expect(started.status).toBe(201)
				yield* Effect.promise(() => entered.promise)
				// The harness's own request, as the session object admits it.
				expect(
					yield* (yield* SessionClient).forSession(session_id).runnerBeginModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id: "after_sleep",
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: '{"type":"unknown"}',
					}),
				).toMatchObject({ allowed: false, reason: "budget_reached" })
				resume.resolve()
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		resume.resolve()
		await world.closeAll()
	}
})

it("stops a turn's next model request once its own tool calls' machine time, not yet recorded, crosses a blocking machine_ms budget", async () => {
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
				const session_id = SessionId.make(session.id)
				const created = yield* sendRequest(fetch, {
					method: "POST",
					path: "/v1/budgets",
					headers: AUTH_HEADERS,
					body: {
						name: "Machine time",
						scope_kind: "session",
						scope_resource_id: session_id,
						metric: "machine_ms",
						window_kind: "lifetime",
						hard_limit: 1000,
						action: "block",
					},
				})
				expect(created.status).toBe(201)
				const started = yield* sendRequest(fetch, {
					method: "POST",
					path: `/v1/sessions/${session_id}/runs`,
					headers: AUTH_HEADERS,
					body: { prompt: "Again" },
				})
				expect(started.status).toBe(201)
				yield* Effect.promise(() => entered.promise)
				// The harness's own request, as the session object admits it.
				expect(
					yield* (yield* SessionClient).forSession(session_id).runnerBeginModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id: "after_tool",
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: '{"type":"unknown"}',
						turn_machine_ms: 1004,
					}),
				).toMatchObject({ allowed: false, reason: "budget_reached" })
				resume.resolve()
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		resume.resolve()
		await world.closeAll()
	}
})
