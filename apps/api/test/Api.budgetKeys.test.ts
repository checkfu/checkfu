import { expect, it } from "@effect/vitest"
import type { CreateBudgetBody } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it("answers a repeated budget create with the budget its key made", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 4, 2),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const send = (
					method: string,
					path: string,
					body?: Partial<CreateBudgetBody>,
					key?: string,
				) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(apiFetch, {
							method,
							path,
							headers: {
								...AUTH_HEADERS,
								...(key === undefined ? {} : { "idempotency-key": key }),
							},
							...(body === undefined ? {} : { body }),
						})
						const answer = (yield* Effect.promise(() => response.json())) as {
							readonly id: string
							readonly hard_limit: number
							readonly data: ReadonlyArray<unknown>
							readonly error?: { readonly code?: string }
						}
						return { ...answer, status: response.status }
					})
				const team = { name: "Team", hard_limit: 100 }
				const first = yield* send("POST", "/v1/budgets", team, "budget-key")
				expect(first.status).toBe(201)
				yield* send("POST", `/v1/budgets/${first.id}`, { hard_limit: 200 })
				const again = yield* send("POST", "/v1/budgets", team, "budget-key")
				expect([again.status, again.id, again.hard_limit]).toEqual([201, first.id, 200])
				const other = yield* send("POST", "/v1/budgets", { ...team, name: "Other" }, "budget-key")
				expect([other.status, other.error?.code]).toEqual([409, "idempotency_key_reused"])
				const unkeyed = yield* send("POST", "/v1/budgets", team)
				expect(unkeyed.id).not.toBe(first.id)
				expect((yield* send("GET", "/v1/budgets")).data).toHaveLength(2)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
