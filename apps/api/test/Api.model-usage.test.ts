import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { messageContent, SendUserMessage } from "@checkfu/domain/Session/SendUserMessage.command"
import { ModelUsageHistory } from "@checkfu/domain/Usage/ModelUsageHistory.view"
import { SessionUsage } from "@checkfu/domain/Usage/SessionUsage.aggregate"
import { BeginModelUsage, SettleModelUsage } from "@checkfu/domain/Usage/RecordModelUsage.command"
import {
	BeginModelUsageDecision,
	SettleModelUsageDecision,
} from "@checkfu/domain/Usage/RecordModelUsage.decision"
import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import { ModelUsageCalls } from "@checkfu/harnesses/usage"
import { Checkfu } from "@checkfu/sdk/client"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { ApiCalls } from "../src/Api.ts"
import { commitForStream } from "../src/Http/HttpHelpers.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it("validates Checkfu Session IDs where portable model receipts enter the API", () => {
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
	expect(Schema.is(ApiCalls.beginModelUsage.args)([begin])).toBe(false)
	expect(Schema.is(ApiCalls.settleModelUsage.args)([settle])).toBe(false)
	expect(Schema.is(ApiCalls.beginModelUsage.args)([{ ...begin, session_id: "sess_z" }])).toBe(true)
	expect(Schema.is(ApiCalls.settleModelUsage.args)([{ ...settle, session_id: "sess_z" }])).toBe(
		true,
	)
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
						const sessions = yield* Session
						yield* sessions.send(
							new SendUserMessage({ session_id, content: messageContent("Review the source") }),
						)
						yield* Effect.promise(() => entered.promise)
						const begin = yield* BeginModelUsageDecision
						const settle = yield* SettleModelUsageDecision
						const price = JSON.stringify({
							type: "catalog",
							currency: "USD",
							source: "saved-pricing-fixture",
							per_million_tokens: { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 },
							tiers: [],
							image_output_per_million_tokens: null,
							long_cache_write_input_multiplier: 2,
						})
						const history = yield* ModelUsageHistory
						const recordRequest = Effect.fnUntraced(function* (request_id: string) {
							const receipt = yield* begin.send(
								new BeginModelUsage({
									session_id,
									request_id,
									turn: 1,
									provider: "openai",
									model: "gpt-4o-mini",
									pricing_json: price,
								}),
							)
							const atLeast = commitForStream(receipt.commits, `SessionUsage/${session_id}`)
							if (atLeast === undefined) {
								return yield* Effect.die(
									new Error("The request receipt has no usage stream commit"),
								)
							}
							yield* history.get(SessionUsage.ref(session_id), { atLeast })
						})
						for (const request_id of ["priced", "unpriced", "unfinished"]) {
							yield* recordRequest(request_id)
						}
						const priced = new SettleModelUsage({
							session_id,
							request_id: "priced",
							usage_known: true,
							...emptyTokenCounts,
							input_tokens: 10,
							output_tokens: 2,
							cost: { type: "catalog_estimate", micro_usd: 36 },
						})
						yield* settle.send(priced)
						yield* settle.send(priced)
						yield* settle.send(
							new SettleModelUsage({
								session_id,
								request_id: "unpriced",
								usage_known: false,
								...emptyTokenCounts,
								cost: { type: "unknown", micro_usd: null },
							}),
						)
						const summary = yield* Effect.promise(() => sdk.sessions.usage.retrieve(session_id))
						expect(summary).toMatchObject({
							requests_started: 3,
							requests_settled: 2,
							unpriced_requests: 1,
							unreported_usage_requests: 1,
							known_cost_micro_usd: 36,
							recorded_usage: { input_tokens: 10, output_tokens: 2 },
						})
						expect(summary.recorded_since).not.toBeNull()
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
						expect(ids).toEqual(["priced", "unpriced", "unfinished"])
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
						expect(fullPage.data).toHaveLength(15)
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
