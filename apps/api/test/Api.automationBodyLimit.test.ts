import { expect, it } from "@effect/vitest"
import { MAX_SESSION_BODY_BYTES } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

// 96,000 characters of three bytes each.
const graph = {
	start: "n0",
	nodes: Object.fromEntries(
		Array.from({ length: 24 }, (_, index) => [
			`n${index}`,
			{
				type: "approve",
				message: "漢".repeat(4000),
				then: {
					approved: index === 23 ? null : `n${index + 1}`,
					declined: null,
					timed_out: null,
				},
			},
		]),
	),
}

it("takes an Automation whose nodes are long in any script, up to 2 MiB a request", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const send = (method: string, path: string, body: unknown) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(fetch, { method, path, headers: AUTH_HEADERS, body })
						const answer = (yield* Effect.promise(() => res.json())) as { readonly id: string }
						return { status: res.status, answer }
					})
				const created = yield* send("POST", "/v1/automations", { name: "Long", ...graph })
				expect(created.status).toBe(201)
				const path = `/v1/automations/${created.answer.id}`
				const statuses = [
					yield* send("POST", path, { name: "Longer", ...graph }),
					yield* send("PUT", `${path}/draft`, {
						revision: 0,
						base_revision: 2,
						definition: { name: "Draft", ...graph },
					}),
					yield* send("POST", "/v1/automations/test", { ...graph, trigger: { body: "" } }),
					yield* send("POST", "/v1/automations/test_tools", graph),
				].map(({ status }) => status)
				expect(statuses).toEqual([200, 200, 200, 200])
				const over = yield* send("POST", "/v1/automations", {
					name: "x".repeat(MAX_SESSION_BODY_BYTES),
				})
				expect(over.status).toBe(413)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
