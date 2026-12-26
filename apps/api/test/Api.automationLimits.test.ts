import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const approvals = (last: number) => ({
	start: "n0",
	nodes: Object.fromEntries(
		Array.from({ length: 25 }, (_, index) => [
			`n${index}`,
			{
				type: "approve",
				message: "a".repeat(index === 24 ? last : 3900),
				then: {
					approved: index === 24 ? null : `n${index + 1}`,
					declined: null,
					timed_out: null,
				},
			},
		]),
	),
})

it("stores an Automation's nodes up to 100,000 characters and names the size it refuses", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const create = (last: number) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(fetch, {
							method: "POST",
							path: "/v1/automations",
							headers: AUTH_HEADERS,
							body: { name: "Approvals", ...approvals(last) },
						})
						return { status: res.status, text: yield* Effect.promise(() => res.text()) }
					})
				const fits = 100_000 - JSON.stringify(approvals(0)).length
				expect((yield* create(fits)).status).toBe(201)
				const refused = yield* create(fits + 1)
				expect(refused.status).toBe(400)
				expect(refused.text).toContain(
					"The automation's nodes are 100001 characters of JSON together; the most is 100000.",
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
