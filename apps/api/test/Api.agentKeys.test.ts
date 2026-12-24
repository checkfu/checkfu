import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type Agent = {
	readonly id: string
	readonly version: number
	readonly name: string
	readonly system: string | null
	readonly metadata?: Readonly<Record<string, string>>
	readonly model: { readonly id: string; readonly effort?: string | null }
}

it("keeps one agent under a caller's key and saves a version only for a change", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async () => ({
								status: response.status,
								body: (await response.json()) as Agent,
							})),
					)
				const path = `/v1/agents/by-key/${encodeURIComponent("support/eu 1")}`
				expect((yield* call("GET", path)).status).toBe(404)
				const body = {
					name: "Support",
					model: { id: "gpt-5.4", effort: "high" },
					system: "Be brief.",
					metadata: { team: "support", tier: "1" },
				}

				const [first, second] = yield* Effect.all(
					[call("PUT", path, body), call("PUT", path, body)],
					{ concurrency: "unbounded" },
				)
				expect([first.status, second.status]).toEqual([200, 200])
				expect(second.body.id).toBe(first.body.id)
				expect((yield* call("PUT", path, body)).body).toMatchObject({
					id: first.body.id,
					version: 1,
				})

				const changed = yield* call("PUT", path, {
					name: "Support",
					model: "gpt-5.4",
					metadata: { team: "care" },
				})
				expect(changed.body).toMatchObject({
					id: first.body.id,
					version: 2,
					system: null,
					metadata: { team: "care" },
				})
				expect(changed.body.metadata).not.toHaveProperty("tier")
				expect(changed.body.model.effort ?? null).toBeNull()
				expect((yield* call("GET", path)).body).toEqual(changed.body)
				expect((yield* call("GET", `/v1/agents/${first.body.id}`)).body).toEqual(changed.body)
				const fallbacks = [{ id: "gpt-4.1" }]
				const backed = yield* call("PUT", path, {
					...body,
					model: { id: "gpt-4o-mini", fallbacks },
				})
				expect(backed.body.model).toMatchObject({ fallbacks })
				expect((yield* call("PUT", path, body)).body.model).not.toHaveProperty("fallbacks")
				expect((yield* call("PUT", "/v1/agents/by-key/other", body)).body.id).not.toBe(
					first.body.id,
				)

				expect((yield* call("POST", `/v1/agents/${first.body.id}/archive`)).status).toBe(200)
				expect((yield* call("GET", path)).status).toBe(404)
				const next = yield* call("PUT", path, body)
				expect(next.body.version).toBe(1)
				expect(next.body.id).not.toBe(first.body.id)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
