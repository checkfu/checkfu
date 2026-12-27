import { vi } from "vitest"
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

it("rejects a stale rename after a concurrent budget cut", async () => {
	const { layer, closeAll, tenantClient } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const { service } = tenantClient
	const { forTenant } = service
	const ready = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const spy = vi.spyOn(service, "forTenant").mockImplementation((id) => {
		const tenant = forTenant(id)
		return {
			...tenant,
			updateWorkspaceBudget: (input) =>
				Effect.gen(function* () {
					if (input.name === "Renamed") {
						ready.resolve()
						yield* Effect.promise(() => release.promise)
					}
					return yield* tenant.updateWorkspaceBudget(input)
				}),
		}
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method: body === undefined ? "GET" : "POST",
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						return { status: response.status, body: yield* Effect.promise(() => response.json()) }
					})
				const created = yield* call("/v1/budgets", {
					name: "Team",
					hard_limit: 50_000_000,
					action: "block",
					window_kind: "lifetime",
				})
				const path = `/v1/budgets/${(created.body as { id: string }).id}`
				const [rename, cut] = yield* Effect.all(
					[
						call(path, { name: "Renamed", reason: "stale rename" }),
						Effect.gen(function* () {
							yield* Effect.promise(() => ready.promise)
							return yield* call(path, { hard_limit: 10_000_000 })
						}).pipe(Effect.ensuring(Effect.sync(() => release.resolve()))),
					],
					{ concurrency: 2 },
				)
				expect(cut.status).toBe(200)
				expect(rename.status).toBe(409)
				const limits = { hard_limit: 10_000_000, soft_limit: 8_000_000 }
				expect((yield* call(path)).body).toMatchObject({ name: "Team", ...limits })
				expect(JSON.stringify((yield* call("/v1/audit?limit=20")).body)).not.toContain(
					"stale rename",
				)
				expect((yield* call(path, { name: "Renamed" })).body).toMatchObject({
					name: "Renamed",
					...limits,
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		release.resolve()
		spy.mockRestore()
		await closeAll()
	}
})
