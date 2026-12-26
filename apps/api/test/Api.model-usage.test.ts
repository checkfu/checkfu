import { SessionId } from "@checkfu/domain/Session"
import { emptyTokenCounts } from "@checkfu/domain/Usage"
import { ModelUsageCalls } from "@checkfu/pi/usage"
import { Checkfu } from "@checkfu/sdk/client"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

it("accepts portable session names in harness model receipts", () => {
	const begin = {
		session_id: "team/session",
		turn: 1,
		request_id: "request-1",
		provider: "openai",
		model: "gpt-4o-mini",
		pricing_json: '{"type":"unknown"}',
	}
	const settle = {
		session_id: begin.session_id,
		request_id: begin.request_id,
		usage_known: false,
		cost: { type: "unknown", micro_usd: null } as const,
		...emptyTokenCounts,
	}
	expect(Schema.is(ModelUsageCalls.beginModelUsage.args)([begin])).toBe(true)
	expect(Schema.is(ModelUsageCalls.settleModelUsage.args)([settle])).toBe(true)
})

it(
	"reads recorded receipts through HTTP and SDK without repricing history or hiding unknown requests",
	{ tags: ["acceptance"] },
	async () => {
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
					const run = Effect.runPromiseWith(yield* Effect.context<never>())
					const client: typeof globalThis.fetch = (input, init) => {
						const request = new Request(input, init)
						const url = new URL(request.url)
						return run(
							sendRequest(fetch, {
								method: request.method,
								path: url.pathname + url.search,
								...(request.body === null ? {} : { rawBody: request.body }),
								headers: Object.fromEntries(request.headers),
							}),
						)
					}
					const session = yield* createIdleSession(fetch)
					const session_id = SessionId.make(session.id)
					const sdk = new Checkfu({
						baseURL: "http://localhost",
						apiKey: AUTH_HEADERS.authorization.slice(7),
						fetch: client,
					})
					try {
						const empty = yield* Effect.promise(() => sdk.sessions.usage.retrieve(session_id))
						expect(empty).toMatchObject({
							scope: "recorded_requests",
							requests_started: 0,
							known_cost_micro_usd: null,
							recorded_since: null,
						})
						const sent = yield* sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session_id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: [
									{
										type: "user.message",
										content: [{ type: "text", text: "Review the source" }],
									},
								],
							},
						})
						expect(sent.status).toBe(200)
						yield* Effect.promise(() => entered.promise)
						const runner = yield* SessionRunner
						const price = JSON.stringify({
							type: "catalog",
							currency: "USD",
							source: "saved-pricing-fixture",
							per_million_tokens: { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 },
							tiers: [],
							image_output_per_million_tokens: null,
							long_cache_write_input_multiplier: 2,
						})
						const recordRequest = Effect.fnUntraced(function* (request_id: string) {
							const started = yield* runner.beginModelUsage({
								session_id,
								workspace_id: DEFAULT_WORKSPACE_ID,
								request_id,
								turn: 1,
								provider: "openai",
								model: "gpt-4o-mini",
								pricing_json: price,
							})
							expect(started).toEqual({ allowed: true })
						})
						for (const request_id of ["priced", "reported", "unpriced", "unfinished"]) {
							yield* recordRequest(request_id)
						}
						const cachedUsage = {
							cache_read_input_tokens: 6,
							cache_creation_input_tokens: 3,
							cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 2 },
						}
						const priced = {
							session_id,
							workspace_id: DEFAULT_WORKSPACE_ID,
							agent_id: "agnt_test",
							request_id: "priced",
							model: "gpt-4o-mini",
							status: "settled" as const,
							input_tokens: 10,
							output_tokens: 2,
							total_tokens: 12,
							cost_micro_usd: 36,
							priced: true,
						}
						yield* runner.settleModelUsage(priced)
						yield* runner.settleModelUsage(priced)
						yield* runner.settleModelUsage({
							...priced,
							request_id: "reported",
							cached: {
								cache_read_tokens: 6,
								cache_write_5m_tokens: 1,
								cache_write_1h_tokens: 2,
							},
							cost_micro_usd: 40,
							cost_reported: true,
						})
						yield* runner.settleModelUsage({
							session_id,
							workspace_id: DEFAULT_WORKSPACE_ID,
							agent_id: "agnt_test",
							request_id: "unpriced",
							model: "gpt-4o-mini",
							status: "settled",
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							cost_micro_usd: 0,
							priced: false,
						})
						const summary = yield* Effect.promise(() => sdk.sessions.usage.retrieve(session_id))
						expect(summary).toMatchObject({
							requests_started: 4,
							requests_settled: 3,
							unpriced_requests: 1,
							unreported_usage_requests: 1,
							known_cost_micro_usd: 76,
							recorded_usage: { input_tokens: 20, output_tokens: 4, ...cachedUsage },
						})
						expect(summary.recorded_since).not.toBeNull()
						yield* (yield* SessionClient).forSession(session_id).flushTenantOutbox()
						const workspaceUsage = yield* (yield* TenantClient)
							.forTenant(DEFAULT_WORKSPACE_ID)
							.listUsageLedgerRows({ workspace_id: DEFAULT_WORKSPACE_ID, session_id })
						expect(workspaceUsage.totals).toMatchObject({
							requests: 3,
							unpriced_requests: 1,
							cost_micro_usd: 76,
						})
						const ids: Array<string> = []
						let page: string | undefined
						const seen = new Set<string>()
						do {
							const result = yield* Effect.promise(() =>
								sdk.sessions.usage.requests.list(session_id, {
									limit: 1,
									...(page === undefined ? {} : { page }),
								}),
							)
							for (const item of result.data) {
								ids.push(item.id)
								expect(item.pricing).toEqual(JSON.parse(price))
								if (item.id === "priced") {
									expect(item.cost).toEqual({ type: "catalog_estimate", micro_usd: 36 })
								} else if (item.id === "reported") {
									expect(item.cost).toEqual({ type: "provider_reported", micro_usd: 40 })
									expect(item.usage).toEqual({ input_tokens: 10, output_tokens: 2, ...cachedUsage })
								} else {
									expect(item.cost).toEqual({ type: "unknown", micro_usd: null })
								}
								if (item.id === "unfinished") {
									expect(item).toMatchObject({ status: "pending", settled_at: null, usage: null })
								}
							}
							page = result.next_page ?? undefined
							if (page !== undefined) {
								expect(seen.has(page)).toBe(false)
								seen.add(page)
							}
						} while (page !== undefined)
						expect(ids).toEqual(["priced", "reported", "unpriced", "unfinished"])
						const backwards = yield* Effect.promise(() =>
							sdk.sessions.usage.requests.list(session_id, { order: "desc" }),
						)
						expect(backwards.data.map((item) => item.id)).toEqual([...ids].reverse())
						for (const suffix of ["usage", "usage/requests"]) {
							expect(
								(yield* sendRequest(fetch, {
									method: "GET",
									path: `/v1/sessions/${session_id}/${suffix}`,
								})).status,
							).toBe(401)
							expect(
								(yield* sendRequest(fetch, {
									method: "GET",
									path: `/v1/sessions/sess_missing/${suffix}`,
									headers: AUTH_HEADERS,
								})).status,
							).toBe(404)
						}
						for (let index = 0; index < 12; index++) {
							yield* recordRequest(`extra-${index}`)
						}
						const firstPage = yield* Effect.promise(() =>
							sdk.sessions.usage.requests.list(session_id),
						)
						expect(firstPage.data).toHaveLength(10)
						expect(firstPage.next_page).not.toBeNull()
						const listed = (limit: number) =>
							sendRequest(fetch, {
								method: "GET",
								path: `/v1/sessions/${session_id}/usage/requests?limit=${limit}`,
								headers: AUTH_HEADERS,
							})
						const full = yield* listed(100)
						expect(full.status).toBe(200)
						const fullPage = (yield* Effect.promise(() => full.json())) as {
							readonly data: ReadonlyArray<unknown>
							readonly next_page: string | null
						}
						expect(fullPage.data).toHaveLength(16)
						expect(fullPage.next_page).toBeNull()
						expect((yield* listed(101)).status).toBe(400)
					} finally {
						yield* Effect.promise(() => sdk.close())
					}
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			resume.resolve()
			await world.closeAll()
		}
	},
)

it("ends a turn spend stops while its pause for an answer is written, and takes the next message", async () => {
	const limit = 100
	let stop: (() => Promise<void>) | undefined
	const world = makePiDurableTestLayer(
		async (model) => ({
			...makeAssistantReply(model, null, "", 1, 1),
			content: [{ type: "toolCall", id: "c1", name: "lookup_order", arguments: { order: 1 } }],
			stopReason: "toolUse",
		}),
		{
			mcpTools: [],
			wrapSessionClient: (client) => ({
				...client,
				forSession: (id) => {
					const stub = client.forSession(id)
					return {
						...stub,
						endTurnSegment: (input) => {
							const spend = input.ending.type === "parked" ? stop : undefined
							if (spend === undefined) {
								return stub.endTurnSegment(input)
							}
							stop = undefined
							return Effect.andThen(Effect.promise(spend), stub.endTurnSegment(input))
						},
					}
				},
			}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const runner = yield* SessionRunner
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				const post = <A>(path: string, body: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body,
						})
						expect(response.status).toBeLessThan(300)
						return (yield* Effect.promise(() => response.json())) as A
					})
				const agent = yield* post<{ readonly id: string }>("/v1/agents", {
					name: "Orders",
					model: "gpt-4o-mini",
					tools: [
						{
							type: "custom",
							name: "lookup_order",
							description: "Looks up an order.",
							input_schema: { type: "object", properties: { order: { type: "integer" } } },
						},
					],
				})
				const environment = yield* post<{ readonly id: string }>("/v1/environments", {
					name: "Orders",
				})
				const { id } = yield* post<{ readonly id: string }>("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				const session_id = SessionId.make(id)
				const say = (text: string) =>
					post(`/v1/sessions/${id}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text }] }],
					})
				yield* post(`/v1/sessions/${id}`, { model_spend_limit_micro_usd: limit })
				const request = {
					session_id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					request_id: "costly",
					model: "gpt-4o-mini",
				}
				stop = () =>
					run(
						Effect.andThen(
							runner.beginModelUsage({
								...request,
								turn: 1,
								provider: "openai",
								pricing_json: '{"type":"unknown"}',
							}),
							runner.settleModelUsage({
								...request,
								agent_id: agent.id,
								status: "settled",
								input_tokens: 0,
								output_tokens: 0,
								total_tokens: 0,
								cost_micro_usd: 5 * limit,
								priced: true,
							}),
						).pipe(Effect.asVoid),
					)
				yield* say("Go")
				expect((yield* runner.waitForTurnSettlement(session_id, 1, "3 seconds")).settled).toBe(true)
				const listed = yield* sendRequest(fetch, {
					method: "GET",
					path: `/v1/sessions/${id}/events`,
					headers: AUTH_HEADERS,
				})
				const { data } = (yield* Effect.promise(() => listed.json())) as {
					readonly data: ReadonlyArray<{ readonly type: string }>
				}
				expect(data.filter((event) => event.type === "session.status_idle")).toMatchObject([
					{ turn: 1, stop_reason: { type: "budget_reached" } },
				])
				yield* post(`/v1/sessions/${id}`, { model_spend_limit_micro_usd: 1_000_000 })
				yield* say("More")
				expect((yield* runner.waitForTurnSettlement(session_id, 2, "3 seconds")).settled).toBe(true)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("allows parallel calls under budget, refuses unpriced and >=1x starts, and aborts runaway spend at 2x", async () => {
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
				const sessionClient = yield* SessionClient
				const limit = 100

				const updatedLimit = yield* sendRequest(fetch, {
					method: "POST",
					path: `/v1/sessions/${session_id}`,
					headers: AUTH_HEADERS,
					body: { model_spend_limit_micro_usd: limit },
				})
				expect(updatedLimit.status).toBe(200)
				const startedTurn = yield* sendRequest(fetch, {
					method: "POST",
					path: `/v1/sessions/${session_id}/events`,
					headers: AUTH_HEADERS,
					body: {
						events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "Run parallel calls" }],
							},
						],
					},
				})
				expect(startedTurn.status).toBe(200)
				yield* Effect.promise(() => entered.promise)

				const startRequest = (request_id: string) =>
					runner.beginModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id,
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: '{"type":"unknown"}',
					})

				// 1. Parallel calls under budget all start while none have settled.
				expect(yield* startRequest("par-1")).toEqual({ allowed: true, capped: true })
				expect(yield* startRequest("par-2")).toEqual({ allowed: true, capped: true })
				expect(yield* startRequest("par-3")).toEqual({ allowed: true, capped: true })

				// 2. Settling par-1 at >= 1x refuses starting par-4, but does NOT abort at < 2x.
				expect(
					yield* runner.settleModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_id: "agnt_test",
						request_id: "par-1",
						model: "gpt-4o-mini",
						status: "settled",
						input_tokens: 0,
						output_tokens: 0,
						total_tokens: 0,
						cost_micro_usd: 110,
						priced: true,
					}),
				).toEqual({ ok: true, abortRunaway: false })
				expect(yield* startRequest("par-4")).toEqual({
					allowed: false,
					reason: "budget_reached",
				})
				expect(world.workspaceCalls).not.toContain(`interrupt ${session_id} 1`)

				// 3. Settling par-2 pushes settled spend to 210 >= 2x (200) -> aborts in-flight turn!
				expect(
					yield* runner.settleModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_id: "agnt_test",
						request_id: "par-2",
						model: "gpt-4o-mini",
						status: "settled",
						input_tokens: 0,
						output_tokens: 0,
						total_tokens: 0,
						cost_micro_usd: 100,
						priced: true,
					}),
				).toEqual({ ok: true, abortRunaway: true })
				yield* Effect.promise(() =>
					expect.poll(() => world.workspaceCalls).toContain(`interrupt ${session_id} 1`),
				)
				resume.resolve()
				expect((yield* runner.waitForTurnSettlement(session_id, 1, "3 seconds")).settled).toBe(true)
				expect(yield* sessionClient.forSession(session_id).getState()).toMatchObject({
					status: "idle",
					lastStopReason: "budget_reached",
					spend: { settledMicroUsd: 210, limitMicroUsd: 100 },
				})

				// 4. Separate session: unpriced request under limit still refuses starts.
				const session2 = yield* createIdleSession(fetch)
				const session2Id = SessionId.make(session2.id)
				expect(
					(yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${session2Id}`,
						headers: AUTH_HEADERS,
						body: { model_spend_limit_micro_usd: 1000 },
					})).status,
				).toBe(200)
				expect(
					(yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${session2Id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Check unpriced" }],
								},
							],
						},
					})).status,
				).toBe(200)
				expect(
					yield* runner.beginModelUsage({
						session_id: session2Id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id: "unpriced-1",
						turn: 1,
						provider: "openai",
						model: "unknown-model",
						pricing_json: '{"type":"unknown"}',
					}),
				).toEqual({ allowed: true, capped: true })
				yield* runner.settleModelUsage({
					session_id: session2Id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					agent_id: "agnt_test",
					request_id: "unpriced-1",
					model: "unknown-model",
					status: "settled",
					input_tokens: 0,
					output_tokens: 0,
					total_tokens: 0,
					cost_micro_usd: 0,
					priced: false,
				})
				expect(
					yield* runner.beginModelUsage({
						session_id: session2Id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id: "unpriced-2",
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: '{"type":"unknown"}',
					}),
				).toEqual({
					allowed: false,
					reason: "budget_unavailable",
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		resume.resolve()
		await world.closeAll()
	}
})

it("stops every session a blocking budget covers after one of them makes a request of unknown price, until the budget is paused or raised", async () => {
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
				const call = (method: "GET" | "POST", path: string, body?: unknown) =>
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
								body: (await response.json()) as {
									readonly id: string
									readonly agent?: { readonly id: string }
									readonly environment_id?: string
								},
							})),
					)
				const first = yield* createIdleSession(fetch)
				const pinned = (yield* call("GET", `/v1/sessions/${first.id}`)).body
				const running = Effect.gen(function* () {
					const session = (yield* call("POST", "/v1/sessions", {
						agent: pinned.agent?.id,
						environment_id: pinned.environment_id,
					})).body
					const started = yield* call("POST", `/v1/sessions/${session.id}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text: "Go" }] }],
					})
					expect(started.status).toBe(200)
					const read = yield* call("GET", `/v1/sessions/${session.id}`)
					return {
						id: SessionId.make(session.id),
						agentId: read.body.agent?.id ?? "",
					}
				})
				const a = yield* running
				yield* Effect.promise(() => entered.promise)
				const smallest = yield* call("POST", "/v1/budgets", { name: "Smallest", hard_limit: 1 })
				expect(smallest.body).toMatchObject({ soft_limit: 1, soft_threshold_reached: false })
				expect((yield* call("POST", `/v1/budgets/${smallest.body.id}/archive`)).status).toBe(200)
				const budget = yield* call("POST", "/v1/budgets", {
					name: "Agent cap",
					scope_kind: "agent",
					scope_resource_id: a.agentId,
					metric: "total_spend_micro_usd",
					window_kind: "monthly",
					soft_limit: 0,
					hard_limit: 1000,
					action: "block",
				})
				expect(budget.status).toBe(201)
				const budgetId = budget.body.id
				const begin = (session: { readonly id: SessionId; readonly agentId: string }, id: string) =>
					runner.beginModelUsage({
						session_id: session.id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id: id,
						turn: 1,
						provider: "custom",
						model: "fake-1",
						pricing_json: '{"type":"unknown"}',
					})

				expect(yield* begin(a, "a-1")).toEqual({ allowed: true, capped: true })
				yield* runner.settleModelUsage({
					session_id: a.id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					agent_id: a.agentId,
					request_id: "a-1",
					model: "fake-1",
					status: "settled",
					input_tokens: 10,
					output_tokens: 2,
					total_tokens: 12,
					cost_micro_usd: 0,
					priced: false,
					record_workspace_budgets: true,
				})

				const b = yield* running
				expect(yield* begin(b, "b-1")).toEqual({
					allowed: false,
					reason: "budget_unavailable",
				})

				expect((yield* call("POST", `/v1/budgets/${budgetId}/pause`)).status).toBe(200)
				const c = yield* running
				expect(yield* begin(c, "c-1")).toEqual({ allowed: true })
				yield* runner.settleModelUsage({
					session_id: c.id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					agent_id: c.agentId,
					request_id: "c-1",
					model: "fake-1",
					status: "settled",
					input_tokens: 1,
					output_tokens: 1,
					total_tokens: 2,
					cost_micro_usd: 0,
					priced: true,
					record_workspace_budgets: true,
				})
				expect((yield* call("POST", `/v1/budgets/${budgetId}/resume`)).status).toBe(200)

				const d = yield* running
				expect(yield* begin(d, "d-1")).toEqual({ allowed: true, capped: true })
				yield* runner.settleModelUsage({
					session_id: d.id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					agent_id: d.agentId,
					request_id: "d-1",
					model: "fake-1",
					status: "settled",
					input_tokens: 1,
					output_tokens: 1,
					total_tokens: 2,
					cost_micro_usd: 0,
					priced: false,
					record_workspace_budgets: true,
				})
				const e = yield* running
				expect(yield* begin(e, "e-1")).toMatchObject({ allowed: false })
				expect((yield* call("POST", `/v1/budgets/${budgetId}`, { hard_limit: 2000 })).status).toBe(
					200,
				)
				expect(yield* begin(e, "e-2")).toEqual({ allowed: true, capped: true })
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		resume.resolve()
		await world.closeAll()
	}
})

it("puts what a turn cost, and how full its context is, on its idle event and its run", async () => {
	const recorded = Promise.withResolvers<void>()
	const world = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done", 1, 1),
		{ beforePrepare: () => Effect.promise(() => recorded.promise) },
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const session = yield* createIdleSession(fetch)
				const session_id = SessionId.make(session.id)
				const runner = yield* SessionRunner
				const get = <A>(path: string) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session_id}/${path}`,
							headers: AUTH_HEADERS,
						})
						return (yield* Effect.promise(() => response.json())) as A
					})
				yield* sendRequest(fetch, {
					method: "POST",
					path: `/v1/sessions/${session_id}/events`,
					headers: AUTH_HEADERS,
					body: { events: [{ type: "user.message", content: [{ type: "text", text: "Go" }] }] },
				})
				for (const [index, request_id] of ["first", "compact_1", "second", "open"].entries()) {
					yield* runner.beginModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id,
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: "{}",
					})
					if (request_id !== "open") {
						yield* runner.settleModelUsage({
							session_id,
							workspace_id: DEFAULT_WORKSPACE_ID,
							agent_id: "agnt_test",
							request_id,
							model: "gpt-4o-mini",
							status: "settled",
							input_tokens: 10 + index,
							output_tokens: 2,
							total_tokens: 12 + index,
							cost_micro_usd: 36,
							priced: true,
						})
					}
				}
				recorded.resolve()
				yield* waitForSession(fetch, session.id, (view) => view.status === "idle")
				const cost = { micro_usd: 108, unpriced_requests: 0, settled: false }
				const context = { used_tokens: 14, compacted: true }
				expect(
					(yield* get<{ readonly data: ReadonlyArray<unknown> }>(
						"events?types=session.status_idle",
					)).data,
				).toMatchObject([{ cost, context }])
				expect((yield* get<{ readonly data: ReadonlyArray<unknown> }>("runs")).data).toMatchObject([
					{ cost, context },
				])
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		recorded.resolve()
		await world.closeAll()
	}
})

it.each(["overspend", "interrupt"] as const)(
	"ends a turn once and keeps its reply when the model finishes just after an %s",
	async (cause) => {
		let beforeReply: () => Promise<void> = async () => {}
		const world = makePiDurableTestLayer(async (model) => {
			await beforeReply()
			return makeAssistantReply(model, null, "Paid answer", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const runner = yield* SessionRunner
					const run = Effect.runPromiseWith(yield* Effect.context<never>())
					const session = yield* createIdleSession(fetch)
					const session_id = SessionId.make(session.id)
					const events = (body?: unknown) =>
						sendRequest(fetch, {
							method: body === undefined ? "GET" : "POST",
							path: `/v1/sessions/${session_id}/events`,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const costly = {
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id: "costly",
						model: "gpt-4o-mini",
					}
					const overspend = Effect.gen(function* () {
						yield* runner.beginModelUsage({
							...costly,
							turn: 1,
							provider: "openai",
							pricing_json: '{"type":"unknown"}',
						})
						const settled = yield* runner.settleModelUsage({
							...costly,
							agent_id: "agnt_test",
							status: "settled",
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							cost_micro_usd: 500,
							priced: true,
						})
						expect(settled).toEqual({ ok: true, abortRunaway: true })
					})
					expect(
						(yield* sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${session_id}`,
							headers: AUTH_HEADERS,
							body: { model_spend_limit_micro_usd: 100 },
						})).status,
					).toBe(200)
					beforeReply = () =>
						run(
							cause === "overspend" ? overspend : events({ events: [{ type: "user.interrupt" }] }),
						).then(() => undefined)
					expect(
						(yield* events({
							events: [{ type: "user.message", content: [{ type: "text", text: "Go" }] }],
						})).status,
					).toBe(200)

					const seen = async (type: string) =>
						(
							(await (await run(events())).json()) as {
								readonly data: ReadonlyArray<{ readonly type: string }>
							}
						).data.filter((event) => event.type === type)
					yield* Effect.promise(() =>
						expect.poll(() => seen("session.status_idle"), { timeout: 3000 }).toHaveLength(1),
					)
					expect(yield* Effect.promise(() => seen("session.status_idle"))).toMatchObject([
						{ stop_reason: { type: cause === "overspend" ? "budget_reached" : "end_turn" } },
					])
					expect(yield* Effect.promise(() => seen("agent.message"))).toMatchObject([
						{ content: [{ type: "text", text: "Paid answer" }] },
					])
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it("moves a budget's default warning with its limit, and keeps one the caller set", async () => {
	const { layer } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	await Effect.runPromise(
		Effect.gen(function* () {
			const { fetch } = yield* makeApiHandler
			const post = (path: string, body: unknown) =>
				Effect.gen(function* () {
					const response = yield* sendRequest(fetch, {
						method: "POST",
						path,
						headers: AUTH_HEADERS,
						body,
					})
					return (yield* Effect.promise(() => response.json())) as { readonly id: string }
				})
			const byDefault = `/v1/budgets/${(yield* post("/v1/budgets", { name: "Default", hard_limit: 50 })).id}`
			expect(yield* post(byDefault, { hard_limit: 500 })).toMatchObject({ soft_limit: 400 })
			expect(yield* post(byDefault, { hard_limit: 1 })).toMatchObject({ soft_limit: 1 })
			expect(yield* post(byDefault, { hard_limit: 10 })).toMatchObject({ soft_limit: 8 })
			expect(yield* post(byDefault, { name: "Renamed" })).toMatchObject({ soft_limit: 8 })
			expect(yield* post(byDefault, { soft_limit: 5 })).toMatchObject({ soft_limit: 5 })
			expect(yield* post(byDefault, { hard_limit: 100 })).toMatchObject({ soft_limit: 5 })
			expect(yield* post(byDefault, { hard_limit: 3 })).toMatchObject({ soft_limit: 3 })
		}).pipe(Effect.scoped, Effect.provide(layer)),
	)
})

it.each([
	{ metric: "total_tokens", hard_limit: 1, spent: 1010, cost: 31_800 },
	// The list has no cached price for this model: 1000 tokens at $30 and 10 at $180 a million.
	{ metric: "total_spend_micro_usd", hard_limit: 20_000, spent: 31_800, cost: 31_800 },
])("stops an agent's next run once a run has spent its $metric budget", async (row) => {
	let answered = 0
	const world = makePiDurableTestLayer(
		async (model) => {
			answered += 1
			const reply = makeAssistantReply(model, null, "Done", 100, 10)
			return { ...reply, usage: { ...reply.usage, cacheRead: 900, totalTokens: 1010 } }
		},
		{ metered: true },
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: "GET" | "POST", path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(
								() =>
									response.json() as Promise<{
										readonly id: string
									}>,
							),
					)
				const agent = yield* call("POST", "/v1/agents", { name: "Agent", model: "gpt-5.5-pro" })
				const budget = yield* call("POST", "/v1/budgets", {
					name: "Agent cap",
					scope_kind: "agent",
					scope_resource_id: agent.id,
					metric: row.metric,
					hard_limit: row.hard_limit,
					action: "block",
				})
				const run = Effect.gen(function* () {
					const session = yield* call("POST", "/v1/sessions", { agent: agent.id })
					return yield* call("POST", `/v1/sessions/${session.id}/runs`, {
						prompt: "Go",
						wait: true,
					})
				})
				yield* run
				expect(yield* call("GET", `/v1/budgets/${budget.id}`)).toMatchObject({
					spent_units: row.spent,
				})
				expect(yield* call("GET", "/v1/usage")).toMatchObject({
					totals: { requests: 1, total_tokens: 1010, cost_micro_usd: row.cost },
				})
				const stopped = {
					status: "stopped",
					stop_reason: { type: "budget_reached" },
					budget_stop: {
						reason: "limit_reached",
						budget: { id: budget.id, name: "Agent cap", scope_kind: "agent" },
					},
				}
				for (const _ of [2, 3]) {
					expect(yield* run).toMatchObject(stopped)
				}
				expect(
					yield* call("POST", `/v1/agents/${agent.id}/message`, { input: "Go" }),
				).toMatchObject({ ...stopped, text: null })
				expect(answered).toBe(1)
				expect(yield* call("GET", `/v1/budgets/${budget.id}`)).toMatchObject({
					spent_units: row.spent,
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
