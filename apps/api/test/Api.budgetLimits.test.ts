import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it("refuses a budget whose limits or scope do not fit, and stores nothing of it", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						const answer = (yield* Effect.promise(() => response.json())) as {
							readonly id: string
							readonly data: ReadonlyArray<{ readonly id: string }>
						}
						return { ...answer, status: response.status }
					})
				const budget = { name: "Team", hard_limit: 100 }
				const { id } = yield* call("POST", "/v1/budgets", { ...budget, soft_limit: 40 })
				const saved = yield* call("GET", `/v1/budgets/${id}`)

				for (const limits of [
					{ hard_limit: 0 },
					{ hard_limit: -1 },
					{ soft_limit: -1 },
					{ soft_limit: 101 },
				]) {
					expect((yield* call("POST", "/v1/budgets", { ...budget, ...limits })).status).toBe(400)
					expect((yield* call("POST", `/v1/budgets/${id}`, limits)).status).toBe(400)
				}
				for (const scope of [
					{ scope_kind: "agent" },
					{ scope_kind: "session", scope_resource_id: "" },
					{ scope_kind: "workspace", scope_resource_id: "agent_1" },
				]) {
					expect((yield* call("POST", "/v1/budgets", { ...budget, ...scope })).status).toBe(400)
				}

				expect(yield* call("GET", `/v1/budgets/${id}`)).toEqual(saved)
				expect((yield* call("GET", "/v1/budgets")).data.map((listed) => listed.id)).toEqual([id])
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
