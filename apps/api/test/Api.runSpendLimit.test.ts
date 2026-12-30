import {
	createPiTestRegistry,
	makeScriptedPiModels,
	recordModelRequests,
	withMachineTime,
} from "@checkfu/pi/testing/pi"
import { makeModelUsageRecorder } from "@checkfu/pi/usage"
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import { expect, it, vi } from "vitest"
import { ToolEventsPollInterval } from "../src/Harness/SessionHarness.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ObjectUpdating } from "../src/Placement.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionStub } from "../src/Session/SessionClient.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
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

				expect(yield* begin(1, "r1", 400)).toEqual({ allowed: true, capped: true })
				expect(yield* begin(1, "r2", 400)).toEqual({ allowed: true, capped: true })
				// Asked again after a lost answer, the session still names the cap.
				expect(yield* begin(1, "r1", 400)).toEqual({ allowed: true, capped: true })
				// 400 + 400 in flight leaves 200: a request that may cost 400 is not sent.
				expect(yield* begin(1, "r3", 400)).toEqual({ allowed: false, reason: "budget_reached" })
				expect(yield* begin(1, "unpriced")).toEqual({
					allowed: false,
					reason: "budget_unavailable",
				})
				yield* settle("r1", 100)
				// 100 spent and 400 in flight leave 500.
				expect(yield* begin(1, "r4", 500)).toEqual({ allowed: true, capped: true })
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

it.each([
	[1000, 2000],
	[2000, 1000],
])("keeps a queued %i cap when the same sender adds a %i cap", async (first, second) => {
	const gates = Array.from({ length: 3 }, () => ({
		entered: Promise.withResolvers<void>(),
		resume: Promise.withResolvers<void>(),
	}))
	const world = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done", 1, 1),
		{
			beforePrepare: (turn) =>
				Effect.promise(async () => {
					const gate = gates[turn - 1]
					gate?.entered.resolve()
					await gate?.resume.promise
				}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const session = yield* createIdleSession(fetch)
				const runner = yield* SessionRunner
				const run = (prompt: string, turn: number, limit?: number) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/runs`,
							headers: AUTH_HEADERS,
							body: { prompt, model_spend_limit_micro_usd: limit },
						})
						expect(response.status).toBe(201)
						expect(yield* Effect.promise(() => response.json())).toMatchObject({ turn })
					})
				yield* run("Hold", 1)
				yield* Effect.promise(() => gates[0]!.entered.promise)
				yield* run("First", 2, first)
				yield* run("Second", 3, second)
				for (const [turn, cap] of [
					[2, first],
					[3, second],
				] as const) {
					gates[turn - 2]!.resume.resolve()
					yield* Effect.promise(() => gates[turn - 1]!.entered.promise)
					const begin = (amount: number) =>
						runner.beginModelUsage({
							session_id: SessionId.make(session.id),
							workspace_id: DEFAULT_WORKSPACE_ID,
							turn,
							request_id: `check-${turn}-${amount}`,
							provider: "openai",
							model: "gpt-4o-mini",
							pricing_json: '{"type":"unknown"}',
							max_cost_micro_usd: amount,
						})
					expect(yield* begin(cap)).toEqual({ allowed: true, capped: true })
					expect(yield* begin(1)).toEqual({ allowed: false, reason: "budget_reached" })
				}
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		for (const { resume } of gates) {
			resume.resolve()
		}
		await world.closeAll()
	}
})

/** A turn that waits, with two subagents whose turns wait too, so that a test makes their model requests. */
const delegating = async (
	test: (room: {
		readonly parent: string
		readonly first: string
		readonly second: string
		readonly holder: SessionStub
		readonly post: (path: string, body: unknown) => Effect.Effect<Response>
		readonly begin: (
			session: string,
			request_id: string,
			max_cost_micro_usd?: number | null,
			turn?: number,
		) => Effect.Effect<unknown>
		/** Ends the turns that wait. The next turn of any session waits again. */
		readonly endTurns: Effect.Effect<void>
		readonly settle: (
			session: string,
			request_id: string,
			/** Null when it never became known. */
			cost: number | null | "failed",
		) => Effect.Effect<unknown>
	}) => Effect.Effect<void, never, SessionClient | SessionRunner>,
	limits: { readonly session?: number; readonly run?: number } = {},
	/** What the parent's next answers to its subagents fail with. */
	failures: Array<unknown> = [],
) => {
	const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	const resume = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	const answered = <A>(answer: Effect.Effect<A>) =>
		Effect.suspend(() => (failures.length === 0 ? answer : Effect.die(failures.shift())))
	const world = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done", 1, 1),
		{
			wrapSessionClient: (client) => ({
				forSession: (id) => {
					const object = client.forSession(id)
					return {
						...object,
						admitSubagentRequest: (input) => answered(object.admitSubagentRequest(input)),
						recordSubagentSpend: (report) => answered(object.recordSubagentSpend(report)),
					}
				},
			}),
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
				const runner = yield* SessionRunner
				const parent = (yield* createIdleSession(fetch)).id
				const post = (path: string, body: unknown) =>
					sendRequest(fetch, { method: "POST", path, headers: AUTH_HEADERS, body })
				if (limits.session !== undefined) {
					const changed = yield* post(`/v1/sessions/${parent}`, {
						model_spend_limit_micro_usd: limits.session,
					})
					expect(changed.status).toBe(200)
				}
				const started = yield* post(`/v1/sessions/${parent}/runs`, {
					prompt: "Delegate",
					...(limits.run === undefined ? {} : { model_spend_limit_micro_usd: limits.run }),
				})
				expect(started.status).toBe(201)
				yield* Effect.promise(() => entered[0]!.promise)
				const subagent = (taskId: number) =>
					Effect.map(
						sessionSubagent(parent, 1, taskId, JSON.stringify({ op: "start", task: "Research" })),
						(answer) => {
							expect(answer.is_error, answer.text).toBe(false)
							return answer.subagent_session_id!
						},
					)
				yield* test({
					parent,
					first: yield* subagent(0),
					second: yield* subagent(1),
					holder: (yield* SessionClient).forSession(parent),
					post,
					endTurns: Effect.sync(() => resume[0]!.resolve()),
					begin: (session, request_id, max_cost_micro_usd = 500, turn = 1) =>
						runner.beginModelUsage({
							session_id: SessionId.make(session),
							workspace_id: DEFAULT_WORKSPACE_ID,
							request_id,
							turn,
							provider: "openai",
							model: "gpt-4o-mini",
							pricing_json: '{"type":"unknown"}',
							...(max_cost_micro_usd === null ? {} : { max_cost_micro_usd }),
						}),
					settle: (session, request_id, cost) =>
						runner.settleModelUsage({
							session_id: SessionId.make(session),
							workspace_id: DEFAULT_WORKSPACE_ID,
							agent_id: "agnt_test",
							request_id,
							status: cost === "failed" ? "failed" : "settled",
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							cost_micro_usd: typeof cost === "number" ? cost : 0,
							priced: cost !== null,
							record_workspace_budgets: true,
						}),
				})
				for (const gate of resume) {
					gate.resolve()
				}
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		vi.useRealTimers()
		for (const gate of resume) {
			gate.resolve()
		}
		await world.closeAll()
	}
}

const admitted = { allowed: true, capped: true }
const refused = { allowed: false, reason: "budget_reached" }

it.each([
	{ provider: "openai", id: "gpt-4.1", cacheRead: 5, expected: 5300 },
	{ provider: "anthropic", id: "claude-sonnet-5-6", cacheRead: 0.5, expected: 2300 },
])("caps $provider cache charges before dispatch", (test) =>
	delegating(
		({ parent, holder }) =>
			Effect.gen(function* () {
				let sends = 0
				const run = Effect.runPromiseWith(yield* Effect.context<SessionRunner>())
				const session_id = SessionId.make(parent)
				const runner = yield* SessionRunner
				const reservations: Array<number | undefined> = []
				const models = recordModelRequests(
					makeScriptedPiModels(async (model) => {
						sends++
						return makeAssistantReply(model, null, "Done", 1, 1)
					}),
					parent,
					() => 1,
					() => ({ type: "catalog", source: "operator", explicitlyFree: false }),
					makeModelUsageRecorder({
						begin: (input) => {
							reservations.push(input.max_cost_micro_usd)
							return run(
								Effect.map(
									runner.beginModelUsage({
										...input,
										session_id,
										workspace_id: DEFAULT_WORKSPACE_ID,
									}),
									(outcome) =>
										outcome.allowed
											? { ok: true as const }
											: outcome.reason === "budget_reached"
												? { ok: false as const, stop_reason: outcome.reason }
												: { ok: false as const },
								),
							)
						},
						settle: () => Promise.resolve({ ok: true as const }),
					}),
				)
				const model = models.getModel(test.provider, test.id)
				if (model === undefined) {
					throw new Error("Expected test model")
				}
				yield* Effect.promise(() =>
					models
						.streamSimple(
							{ ...model, cost: { input: 1, output: 3, cacheRead: test.cacheRead, cacheWrite: 0 } },
							// The estimator counts 999 tokens here and one for the empty tool list.
							{ messages: [{ role: "user", content: "x".repeat(3496), timestamp: 1 }] },
							{ maxTokens: 100 },
						)
						.result(),
				)
				expect({ reservations, sends }).toEqual({ reservations: [test.expected], sends: 0 })
				expect((yield* holder.getState())?.spend.turnSpendStop).toBe("budget_reached")
			}),
		{ run: 2000 },
	),
)

it.each<{ readonly session?: number; readonly run?: number }>([{ session: 1000 }, { run: 1000 }])(
	"holds a turn and its subagents together to one limit: %o",
	(limits) =>
		delegating(
			({ parent, first, second, begin, settle }) =>
				Effect.gen(function* () {
					for (const session of [first, second]) {
						expect(yield* begin(session, `${session} one`)).toEqual(admitted)
						yield* settle(session, `${session} one`, 500)
					}
					const sessions = yield* SessionClient
					const own = limits.session === undefined ? "run" : "session"
					for (const session of [first, second, parent]) {
						expect(yield* begin(session, `${session} two`)).toEqual(refused)
						// What the end of the turn will name.
						expect((yield* sessions.forSession(session).getState())?.spend.turnSpendLimit).toBe(
							session === parent ? own : "parent_session",
						)
					}
				}),
			limits,
		),
)

it("gives the last money of a run to one of two subagents that ask at once", () =>
	delegating(
		({ parent, first, second, begin, settle }) =>
			Effect.gen(function* () {
				const answers = yield* Effect.all([begin(first, "one"), begin(second, "two")], {
					concurrency: "unbounded",
				})
				expect(answers).toEqual([admitted, refused])
				// The request of the first to ask, asked again after a lost answer, is the same money.
				expect(yield* begin(first, "one")).toEqual(admitted)
				yield* settle(first, "one", 100)
				expect(yield* begin(parent, "parent", 700)).toEqual(admitted)
			}),
		{ run: 800 },
	))

it("lets a subagent go on when the parent's object lacks a method, and only then", () => {
	const failures: Array<unknown> = []
	const reset = new Error("The object was reset.")
	return delegating(
		({ first, second, begin, settle }) =>
			Effect.gen(function* () {
				failures.push(new ObjectUpdating({ method: "admitSubagentRequest" }))
				expect(yield* begin(first, "updating", 5000)).toEqual({ allowed: true })
				failures.push(reset)
				// The harness asks again; nothing was sent and nothing is held.
				expect((yield* Effect.exit(begin(second, "unreachable", 900)))._tag).toBe("Failure")
				expect(yield* begin(second, "unreachable", 900)).toEqual(admitted)
				failures.push(new ObjectUpdating({ method: "recordSubagentSpend" }))
				yield* settle(second, "unreachable", 100)
				// The report did not arrive, so the request still counts at its most.
				expect(yield* begin(first, "over", 200)).toEqual(refused)
				expect(failures).toEqual([])

				const answer = yield* sessionSubagent(first, 1, 0, '{"op":"start","task":"Research"}')
				expect(answer).toMatchObject({
					is_error: true,
					text: expect.stringContaining("no subagents"),
				})
			}),
		{ run: 1000 },
		failures,
	)
})

it.each([
	{ held: 900, cost: 700, counted: 700 },
	{ held: 900, cost: null, counted: 900 },
])(
	"frees a held request the subagent does not know, and counts $counted when a late report says $cost",
	({ held, cost, counted }) => {
		const started = Date.now()
		vi.useFakeTimers({ toFake: ["Date"], now: started })
		return delegating(
			({ first, second, holder, begin, settle }) =>
				Effect.gen(function* () {
					const lost = { session_id: first, request_id: "lost" }
					const ask = holder.admitSubagentRequest({
						...lost,
						from_parent: true,
						max_cost_micro_usd: held,
						checked: false,
					})
					expect(yield* ask).toEqual(admitted)
					expect(yield* begin(first, "too soon", 2200)).toEqual(refused)
					vi.setSystemTime(started + 120_000)
					expect(yield* begin(second, "later", 100)).toEqual(admitted)
					expect(yield* begin(second, "most", 2100)).toEqual(admitted)
					// Asked again, it must fit again.
					expect(yield* ask).toEqual(refused)
					yield* settle(second, "most", 100)
					yield* holder.recordSubagentSpend({ type: "settled", ...lost, cost_micro_usd: cost })
					yield* holder.recordSubagentSpend({ type: "settled", ...lost, cost_micro_usd: 1 })
					const left = 3000 - 200 - counted
					expect(yield* begin(second, "over", left + 1)).toEqual(refused)
					expect(yield* begin(second, "fits", left)).toEqual(admitted)
				}),
			{ run: 3000 },
		)
	},
)

it("lets a parent with a limit go on after a subagent's request of unknown cost, unless its most was not known either", () =>
	delegating(
		({ parent, first, second, begin, settle }) =>
			Effect.gen(function* () {
				expect(yield* begin(first, "stopped", 300)).toEqual(admitted)
				yield* settle(first, "stopped", null)
				expect(yield* begin(parent, "on")).toEqual(admitted)
				yield* settle(parent, "on", 600)
				expect(yield* begin(parent, "still on")).toEqual(admitted)
				expect(yield* begin(second, "no most", null)).toEqual(admitted)
				yield* settle(second, "no most", null)
				expect(yield* begin(parent, "blocked")).toEqual({
					allowed: false,
					reason: "budget_unavailable",
				})
			}),
		{ session: 1000 },
	))

it("frees at once what a request held when its begin was given up", () =>
	delegating(
		({ first, second, holder, begin, settle }) =>
			Effect.gen(function* () {
				yield* holder.admitSubagentRequest({
					session_id: first,
					request_id: "given up",
					from_parent: true,
					max_cost_micro_usd: 900,
					checked: false,
				})
				yield* settle(first, "given up", "failed")
				expect(yield* begin(second, "next", 1000)).toEqual(admitted)
			}),
		{ run: 1000 },
	))

it("holds a turn that a person starts in a subagent's Session to the parent's limit, not to its ended run's", () =>
	delegating(
		({ first, second, post, begin, settle, endTurns }) =>
			Effect.gen(function* () {
				expect(yield* begin(first, "in the run")).toEqual(admitted)
				yield* settle(first, "in the run", 500)
				yield* endTurns
				const sent = yield* post(`/v1/sessions/${first}/runs`, {
					prompt: "Go on",
					while_running: "queue",
				})
				expect(sent.status, yield* Effect.promise(() => sent.clone().text())).toBe(201)
				const ask = begin(first, "a person's", 5000, 2)
				const waited = yield* ask.pipe(
					Effect.repeat({
						schedule: Schedule.spaced("10 millis"),
						times: 500,
						until: (answer) => JSON.stringify(answer) === JSON.stringify(admitted),
					}),
				)
				expect(waited).toEqual(admitted)
				yield* settle(first, "a person's", 1500)
				expect(yield* begin(first, "over the Session's", 1, 2)).toEqual(refused)
				expect(yield* begin(second, "another", 1)).toMatchObject({ allowed: false })
			}),
		{ session: 2000, run: 1000 },
	))

it.each(["parent", "subagent"] as const)(
	"counts a request of the %s whose cost never became known at its most",
	(payer) =>
		delegating(
			({ parent, first, second, begin, settle }) =>
				Effect.gen(function* () {
					const session = payer === "parent" ? parent : first
					expect(yield* begin(session, "cut", 700)).toEqual(admitted)
					yield* settle(session, "cut", null)
					expect(yield* begin(second, "too much", 400)).toEqual(refused)
					expect(yield* begin(second, "fits", 300)).toEqual(admitted)
				}),
			{ run: 1000 },
		),
)

it("keeps a limit that a person set on the subagent's own Session", () =>
	delegating(
		({ first, second, post, begin, settle }) =>
			Effect.gen(function* () {
				const changed = yield* post(`/v1/sessions/${first}`, { model_spend_limit_micro_usd: 100 })
				expect(changed.status).toBe(200)
				expect(yield* begin(first, "one")).toEqual(admitted)
				yield* settle(first, "one", 100)
				expect(yield* begin(first, "two")).toEqual(refused)
				// The refused request holds nothing: all that is left goes to the other.
				expect(yield* begin(second, "rest", 900)).toEqual(admitted)
			}),
		{ run: 1000 },
	))

it("counts what subagents spend against a blocking workspace budget", () =>
	delegating(({ parent, first, second, post, begin, settle }) =>
		Effect.gen(function* () {
			const created = yield* post("/v1/budgets", {
				name: "Everything",
				scope_kind: "workspace",
				metric: "total_spend_micro_usd",
				window_kind: "lifetime",
				hard_limit: 1000,
				action: "block",
			})
			expect(created.status, yield* Effect.promise(() => created.clone().text())).toBe(201)
			expect(yield* begin(first, "one")).toEqual(admitted)
			yield* settle(first, "one", 1000)
			expect(yield* begin(second, "two")).toEqual(refused)
			expect(yield* begin(parent, "three")).toEqual(refused)
		}),
	))

type SessionRunAnswer = {
	readonly status?: string
	readonly data?: ReadonlyArray<{ readonly status: string; readonly held_by?: unknown }>
}

it("answers a waiting message at once when the turn before it stops at a spend limit, and starts it with the next message", async () => {
	const entered = Promise.withResolvers<void>()
	const resume = Promise.withResolvers<void>()
	const read: Array<string> = []
	const world = makePiDurableTestLayer(async (model, context) => {
		entered.resolve()
		await resume.promise
		read.push(JSON.stringify(context.messages))
		return makeAssistantReply(model, null, "Done", 1, 1)
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const session_id = SessionId.make((yield* createIdleSession(fetch)).id)
				const runner = yield* SessionRunner
				const request = (method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path: `/v1/sessions/${session_id}${path}`,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						return yield* Effect.promise(() => response.json() as Promise<SessionRunAnswer>)
					})
				const usage = {
					session_id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					request_id: "r1",
					model: "gpt-4o-mini",
				}
				yield* request("POST", "", { model_spend_limit_micro_usd: 100 })
				yield* request("POST", "/runs", { prompt: "First" })
				yield* Effect.promise(() => entered.promise)
				yield* runner.beginModelUsage({
					...usage,
					turn: 1,
					provider: "openai",
					pricing_json: '{"type":"unknown"}',
				})
				const second = Effect.map(
					request("GET", "/runs?order=desc&limit=1"),
					({ data }) => data?.[0],
				)
				const waiting = yield* Effect.forkChild(
					request("POST", "/runs", { prompt: "Second", wait: true, timeout_ms: 20_000 }),
				)
				yield* second.pipe(
					Effect.repeat({
						until: (run) => run?.status === "queued",
						schedule: Schedule.spaced("5 millis"),
					}),
				)
				expect(yield* second).toMatchObject({ held_by: null })
				yield* runner.settleModelUsage({
					...usage,
					agent_id: "agnt_test",
					status: "settled",
					input_tokens: 0,
					output_tokens: 0,
					total_tokens: 0,
					cost_micro_usd: 500,
					priced: true,
				})
				resume.resolve()
				const held = { turn: 2, status: "queued", held_by: { type: "budget_reached" } }
				expect(yield* Fiber.join(waiting)).toMatchObject(held)
				expect(yield* second).toMatchObject(held)
				yield* request("POST", "", { model_spend_limit_micro_usd: 1000 })
				expect(yield* request("POST", "/runs", { prompt: "Third", wait: true })).toMatchObject({
					turn: 2,
					status: "completed",
					text: "Done",
					held_by: null,
				})
				expect(read.at(-1)).toMatch(/Second.*Third/)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		resume.resolve()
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
				expect(yield* begin("r1", 400)).toEqual({ allowed: true, capped: true })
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

it.for([
	{ calls: "one call in each reply", ids: (reply: number) => [`call-${reply}`], sent: [0, 1] },
	{ calls: "two calls in one reply that share an id", ids: () => ["same", "same"], sent: [0] },
])(
	"counts a turn's machine time once and stops at a blocking machine_ms budget: $calls",
	async ({ ids, sent }) => {
		const registry = createPiTestRegistry()
		registry.install({
			name: "machine",
			tools: [
				{
					name: "build",
					description: "Runs for 600 ms in the machine.",
					parameters: { type: "object", properties: {} },
					execute: () =>
						Promise.resolve({
							output: [{ type: "text", text: "built" }],
							details: withMachineTime(undefined, {
								started_at: "2026-01-01T00:00:00.000Z",
								duration_ms: 600,
							}),
						}),
				},
			],
		})
		let request = (_model: Model<Api>, _context: TranscriptContext): Promise<AssistantMessage> =>
			Promise.reject(new Error("no session yet"))
		const world = makePiDurableTestLayer((model, context) => request(model, context), {
			registry: () => registry,
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const session_id = SessionId.make(session.id)
					const object = (yield* SessionClient).forSession(session_id)
					const run = Effect.runPromiseWith(yield* Effect.context<RuntimeContext>())
					const read = <A>(path: string) =>
						Effect.gen(function* () {
							const answer = yield* sendRequest(fetch, {
								method: "GET",
								path,
								headers: AUTH_HEADERS,
							})
							return (yield* Effect.promise(() => answer.json())) as A
						})
					const events = read<{
						readonly data: ReadonlyArray<{
							readonly type: string
							readonly stop_reason?: { readonly type: string }
							readonly budget_stop?: { readonly budget: { readonly id: string } | null }
						}>
					}>(`/v1/sessions/${session_id}/events?limit=100`)
					const results = Effect.map(
						events,
						({ data }) => data.filter(({ type }) => type === "agent.tool_result").length,
					)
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
					const budget = (yield* Effect.promise(() => created.json())) as { readonly id: string }
					const answered: Array<number> = []
					const models = recordModelRequests(
						makeScriptedPiModels((model, context) => {
							answered.push(context.messages.filter(({ role }) => role === "toolResult").length)
							return Promise.resolve<AssistantMessage>({
								...makeAssistantReply(model, null, "", 1, 1),
								content: ids(answered.length).map((id) => ({
									type: "toolCall",
									id,
									name: "build",
									arguments: {},
								})),
								stopReason: "toolUse",
							})
						}),
						session_id,
						() => 1,
						() => ({ type: "catalog", source: "test", explicitlyFree: false }),
						makeModelUsageRecorder({
							begin: (input) =>
								run(
									Effect.map(
										object.runnerBeginModelUsage({
											...input,
											session_id,
											workspace_id: DEFAULT_WORKSPACE_ID,
										}),
										(outcome) =>
											outcome.allowed
												? { ok: true as const }
												: outcome.reason === "budget_reached"
													? { ok: false as const, stop_reason: outcome.reason }
													: { ok: false as const },
									),
								),
							settle: () => Promise.resolve({ ok: true as const }),
						}),
					)
					// Each request waits until the results it carries are in the event log.
					request = async (model, context) => {
						const carried = context.messages.filter(({ role }) => role === "toolResult").length
						await run(
							results.pipe(
								Effect.repeat({
									until: (recorded) => recorded === carried,
									schedule: Schedule.spaced("5 millis"),
								}),
								Effect.timeout("5 seconds"),
							),
						)
						return models.streamSimple(model, context, {}).result()
					}
					yield* sendAndSettle(fetch, session_id, ["Build it."], 1)
					expect(answered).toEqual(sent)
					expect(yield* read(`/v1/budgets/${budget.id}`)).toMatchObject({ spent_units: 1200 })
					expect(
						(yield* events).data.findLast(({ type }) => type === "session.status_idle"),
					).toMatchObject({
						stop_reason: { type: "budget_reached" },
						budget_stop: { reason: "limit_reached", budget: { id: budget.id } },
					})
				}).pipe(
					Effect.scoped,
					Effect.provideService(ToolEventsPollInterval, "5 millis"),
					Effect.provide(world.layer),
				),
			)
		} finally {
			await world.closeAll()
		}
	},
)
