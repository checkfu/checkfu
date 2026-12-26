import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Body {
	readonly id: string
	readonly status?: string
	readonly text?: string
	readonly data?: ReadonlyArray<{
		readonly model: string
		readonly usage: { readonly input_tokens: number } | null
	}>
}

const withApi = async (
	statusOf: (model: string) => number,
	use: (
		call: (method: "GET" | "POST", path: string, body?: unknown) => Effect.Effect<Body>,
	) => Effect.Effect<void>,
) => {
	const world = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, `from ${model.id}`, 100, 10),
		{ metered: true, providerStatus: (model) => statusOf(model.id) },
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				yield* use((method, path, body) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						return (yield* Effect.promise(() => response.json())) as Body
					}),
				)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
}

const backed = { name: "Backed", model: { id: "gpt-4.1", fallbacks: [{ id: "gpt-4.1-mini" }] } }

it("answers from a backup model under a session's spend limit, turn after turn, when the first model is limited", () =>
	withApi(
		(model) => (model === "gpt-4.1" ? 429 : 200),
		(call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", backed)
				const session = yield* call("POST", "/v1/sessions", {
					agent: agent.id,
					model_spend_limit_micro_usd: 1_000_000,
				})
				for (const _ of [1, 2]) {
					expect(
						yield* call("POST", `/v1/sessions/${session.id}/runs`, {
							prompt: "Go",
							wait: true,
						}),
					).toMatchObject({ status: "completed", text: "from gpt-4.1-mini" })
				}
				expect(yield* call("GET", `/v1/sessions/${session.id}/usage`)).toMatchObject({
					requests_started: 8,
					unpriced_requests: 0,
					unreported_usage_requests: 0,
				})
				const { data } = yield* call("GET", `/v1/sessions/${session.id}/usage/requests`)
				expect(data?.map(({ model, usage }) => [model, usage?.input_tokens])).toEqual(
					[1, 2].flatMap(() => [
						["gpt-4.1", 0],
						["gpt-4.1", 0],
						["gpt-4.1", 0],
						["gpt-4.1-mini", 100],
					]),
				)
			}),
	))

it.each([400, 401, 429, 503])(
	"leaves a workspace's blocking spend budget open after a request that ended with HTTP %i",
	(status) =>
		withApi(
			(model) => (model === "gpt-4.1" ? status : 200),
			(call) =>
				Effect.gen(function* () {
					const budget = yield* call("POST", "/v1/budgets", {
						name: "Cap",
						scope_kind: "workspace",
						metric: "total_spend_micro_usd",
						hard_limit: 1_000_000,
						action: "block",
					})
					const run = (model: string) =>
						Effect.gen(function* () {
							const agent = yield* call("POST", "/v1/agents", { name: model, model })
							const session = yield* call("POST", "/v1/sessions", { agent: agent.id })
							return yield* call("POST", `/v1/sessions/${session.id}/runs`, {
								prompt: "Go",
								wait: true,
							})
						})
					expect(yield* run("gpt-4.1")).toMatchObject({ status: "failed" })
					expect(yield* call("GET", `/v1/budgets/${budget.id}`)).toMatchObject({
						blocked_by_unpriced_request: false,
						spent_units: 0,
					})
					expect(yield* run("gpt-4.1-mini")).toMatchObject({ status: "completed" })
				}),
		),
)

it.each([504, 524])(
	"keeps the cost of a request that ended with HTTP %i unknown, because a gateway may hide an answer",
	(status) =>
		withApi(
			() => status,
			(call) =>
				Effect.gen(function* () {
					const agent = yield* call("POST", "/v1/agents", { name: "Agent", model: "gpt-4.1" })
					const session = yield* call("POST", "/v1/sessions", {
						agent: agent.id,
						model_spend_limit_micro_usd: 1_000_000,
					})
					yield* call("POST", `/v1/sessions/${session.id}/runs`, { prompt: "Go", wait: true })
					expect(yield* call("GET", `/v1/sessions/${session.id}/usage`)).toMatchObject({
						requests_started: 1,
						unpriced_requests: 1,
						unreported_usage_requests: 1,
					})
					const { data } = yield* call("GET", `/v1/sessions/${session.id}/usage/requests`)
					expect(data?.map(({ usage }) => usage)).toEqual([null])
				}),
		),
)

it.each([429, 503])("tells a person to wait after a run that failed with HTTP %i", (status) =>
	withApi(
		() => status,
		(call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", { name: "Agent", model: "gpt-4.1" })
				const session = yield* call("POST", "/v1/sessions", { agent: agent.id })
				expect(
					yield* call("POST", `/v1/sessions/${session.id}/runs`, { prompt: "Go", wait: true }),
				).toMatchObject({
					status: "failed",
					error: {
						message: expect.stringMatching(/ Wait a while, then send the message again\.$/),
					},
				})
			}),
	),
)
