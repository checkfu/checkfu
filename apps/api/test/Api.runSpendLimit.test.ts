import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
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
