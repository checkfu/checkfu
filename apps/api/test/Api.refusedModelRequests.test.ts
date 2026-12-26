import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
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
	brokenBy: () => string | undefined = () => undefined,
) => {
	const world = makePiDurableTestLayer(
		async (model) => {
			const errorMessage = brokenBy()
			return errorMessage === undefined
				? makeAssistantReply(model, null, `from ${model.id}`, 100, 10)
				: {
						...makeAssistantReply(model, null, "", 0, 0),
						content: [],
						stopReason: "error" as const,
						errorMessage,
					}
		},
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

it.each([400, 401, 429, 503, 521, 523, 525, 526, 530])(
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

it.each([504, 520, 522, 524])(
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
					expect(
						yield* call("POST", `/v1/sessions/${session.id}/runs`, { prompt: "Go", wait: true }),
					).toMatchObject({
						status: "failed",
						error: { message: expect.stringContaining(`OpenAI returned ${status}`) },
					})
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

describe("a sent request that ended without a price", () => {
	const failures = [
		["Connection error.", "model_request_failed_error"],
		["You exceeded your current quota, please check your plan.", "billing_error"],
	] as const

	it.each(failures)(
		"fails the turn with the provider's error under a session's spend limit, and sends nothing more: %s",
		(errorMessage, type) => {
			let broken: string | undefined = errorMessage
			return withApi(
				() => 200,
				(call) =>
					Effect.gen(function* () {
						const agent = yield* call("POST", "/v1/agents", { name: "Agent", model: "gpt-4.1" })
						const session = yield* call("POST", "/v1/sessions", {
							agent: agent.id,
							model_spend_limit_micro_usd: 1_000_000,
						})
						const run = () =>
							call("POST", `/v1/sessions/${session.id}/runs`, { prompt: "Go", wait: true })
						const started = (count: number) =>
							Effect.gen(function* () {
								expect(yield* call("GET", `/v1/sessions/${session.id}/usage`)).toMatchObject({
									requests_started: count,
								})
							})
						expect(yield* run()).toMatchObject({
							status: "failed",
							stop_reason: { type: "retries_exhausted" },
							error: { type, message: expect.stringContaining("OpenAI") },
						})
						yield* started(1)
						broken = undefined
						expect(yield* run()).toMatchObject({
							status: "stopped",
							stop_reason: { type: "budget_unavailable" },
							error: null,
						})
						yield* started(1)
						yield* call("POST", `/v1/sessions/${session.id}`, { model_spend_limit_micro_usd: null })
						expect(yield* run()).toMatchObject({ status: "completed", text: "from gpt-4.1" })
					}),
				() => broken,
			)
		},
	)

	it.each(failures)(
		"does the same under a workspace's blocking spend budget, and holds the next run: %s",
		(errorMessage, type) => {
			let broken: string | undefined = errorMessage
			return withApi(
				() => 200,
				(call) =>
					Effect.gen(function* () {
						yield* call("POST", "/v1/budgets", {
							name: "Cap",
							scope_kind: "workspace",
							metric: "total_spend_micro_usd",
							hard_limit: 1_000_000,
							action: "block",
						})
						const agent = yield* call("POST", "/v1/agents", { name: "Agent", model: "gpt-4.1" })
						const session = yield* call("POST", "/v1/sessions", { agent: agent.id })
						const run = () =>
							call("POST", `/v1/sessions/${session.id}/runs`, { prompt: "Go", wait: true })
						expect(yield* run()).toMatchObject({ status: "failed", error: { type } })
						broken = undefined
						expect(yield* run()).toMatchObject({
							status: "stopped",
							stop_reason: { type: "budget_unavailable" },
						})
						expect(yield* call("GET", `/v1/sessions/${session.id}/usage`)).toMatchObject({
							requests_started: 1,
						})
					}),
				() => broken,
			)
		},
	)

	it("is retried as before when no limit applies", () => {
		let left = 2
		return withApi(
			() => 200,
			(call) =>
				Effect.gen(function* () {
					const agent = yield* call("POST", "/v1/agents", { name: "Agent", model: "gpt-4.1" })
					const session = yield* call("POST", "/v1/sessions", { agent: agent.id })
					expect(
						yield* call("POST", `/v1/sessions/${session.id}/runs`, { prompt: "Go", wait: true }),
					).toMatchObject({ status: "completed", text: "from gpt-4.1" })
					expect(yield* call("GET", `/v1/sessions/${session.id}/usage`)).toMatchObject({
						requests_started: 3,
						unpriced_requests: 2,
					})
				}),
			() => (left-- > 0 ? "Connection error." : undefined),
		)
	})
})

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
