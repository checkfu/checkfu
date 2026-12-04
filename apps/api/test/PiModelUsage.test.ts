import {
	createProviderModels,
	modelPriceEvidence,
} from "@checkfu/cloudflare-harnesses/internal/Providers/Runtime"
import type {
	BeginUsageInput,
	SettleUsageInput,
} from "@checkfu/cloudflare-harnesses/internal/Pi/ModelUsageCalls"
import { recordModelRequests } from "@checkfu/cloudflare-harnesses/internal/Pi/PiModelUsage"
import type { Api, Model } from "@earendil-works/pi-ai"
import { expect, it } from "vitest"

const config = { env: {} }
const modelOf = (): Model<Api> => {
	const model = createProviderModels(config).getModel("openai", "gpt-4o-mini")
	if (model === undefined) {
		throw new Error("The pinned catalog fixture is missing.")
	}
	return {
		...model,
		cost: {
			input: 2,
			output: 8,
			cacheRead: 0.5,
			cacheWrite: 2.5,
			tiers: [{ inputTokensAbove: 200_000, input: 4, output: 16, cacheRead: 1, cacheWrite: 5 }],
		},
	}
}

it.for(["none", "admission", "settlement"] as const)(
	"accounts for provider HTTP retries with %s failure",
	{ tags: ["acceptance", "model-usage-provider-retries"] },
	async (failure, { task }) => {
		Object.assign(task.meta, { contractClause: failure })
		const models = createProviderModels(config)
		const model = modelOf()
		const starts: Array<BeginUsageInput> = []
		const finishes: Array<SettleUsageInput> = []
		const admittedAtDispatch: Array<number> = []
		let dispatches = 0
		const recorded = recordModelRequests(
			models,
			"sess_retry_metered",
			() => 1,
			(model) => modelPriceEvidence(config, model),
			{
				begin: async (input) => {
					starts.push(input)
					if (failure === "admission" && starts.length === 2) {
						throw new Error("private retry admission sentinel")
					}
				},
				settle: async (input) => {
					finishes.push(input)
					if (failure === "settlement") {
						throw new Error("private retry settlement sentinel")
					}
				},
			},
		)
		const message = await recorded.completeSimple(
			model,
			{
				messages: [{ role: "user", content: "Review the source.", timestamp: 0 }],
			},
			{
				apiKey: "fixture-provider-key",
				maxRetries: 1,
				fetch: async () => {
					dispatches++
					admittedAtDispatch.push(starts.length)
					if (dispatches === 1) {
						return new Response(
							JSON.stringify({ error: { message: "Try again.", type: "server_error" } }),
							{
								status: 503,
								headers: { "content-type": "application/json", "retry-after-ms": "1" },
							},
						)
					}
					return new Response(
						"data: " +
							JSON.stringify({
								type: "response.completed",
								response: {
									id: "resp_retry",
									status: "completed",
									model: model.id,
									output: [],
									usage: {
										input_tokens: 4,
										output_tokens: 2,
										total_tokens: 6,
										input_tokens_details: { cached_tokens: 0 },
										output_tokens_details: { reasoning_tokens: 0 },
									},
								},
							}) +
							"\n\n",
						{ headers: { "content-type": "text/event-stream" } },
					)
				},
			},
		)
		if (failure !== "none") {
			expect(message.stopReason).toBe("error")
			expect(dispatches).toBe(1)
			expect(starts).toHaveLength(failure === "admission" ? 2 : 1)
			expect(finishes).toHaveLength(1)
			expect(JSON.stringify(message)).not.toContain("private retry")
			return
		}
		expect(message.stopReason).toBe("stop")
		expect(dispatches).toBe(2)
		expect(starts).toHaveLength(2)
		expect(admittedAtDispatch).toEqual([1, 2])
		expect(finishes.map((receipt) => receipt.request_id)).toEqual(
			starts.map((receipt) => receipt.request_id),
		)
		expect(finishes[0]).toMatchObject({
			usage_known: false,
			cost: { type: "unknown", micro_usd: null },
		})
		expect(finishes[1]).toMatchObject({ usage_known: true, input_tokens: 4, output_tokens: 2 })
	},
)

it.each(["interrupted", "replaced"] as const)(
	"does not send provider HTTP when the originating turn was %s during admission",
	{ tags: ["acceptance", "model-usage-provider-cancellation"] },
	async (change) => {
		const models = createProviderModels(config)
		const model = modelOf()
		const requested = Promise.withResolvers<void>()
		const admission = Promise.withResolvers<void>()
		const abort = new AbortController()
		const starts: Array<BeginUsageInput> = []
		const settled: Array<SettleUsageInput> = []
		let turn = 1
		let dispatches = 0
		const recorder = recordModelRequests(
			models,
			"sess_interrupted",
			() => turn,
			(model) => modelPriceEvidence(config, model),
			{
				begin: (input) => {
					starts.push(input)
					requested.resolve()
					return admission.promise
				},
				settle: async (input) => {
					settled.push(input)
				},
			},
		)
		const reply = recorder.completeSimple(
			model,
			{
				messages: [{ role: "user", content: "Review the source.", timestamp: 0 }],
			},
			{
				signal: abort.signal,
				apiKey: "fixture-provider-key",
				maxRetries: 0,
				fetch: async () => {
					dispatches++
					return new Response(
						"data: " +
							JSON.stringify({
								type: "response.completed",
								response: {
									id: "resp_cancelled_turn",
									status: "completed",
									model: model.id,
									output: [],
									usage: {
										input_tokens: 4,
										output_tokens: 2,
										total_tokens: 6,
										input_tokens_details: { cached_tokens: 0 },
										output_tokens_details: { reasoning_tokens: 0 },
									},
								},
							}) +
							"\n\n",
						{ headers: { "content-type": "text/event-stream" } },
					)
				},
			},
		)
		await requested.promise
		if (change === "interrupted") {
			abort.abort()
		} else {
			turn += 1
		}
		admission.resolve()
		const result = await reply
		expect(dispatches).toBe(0)
		expect(["aborted", "error"]).toContain(result.stopReason)
		expect(starts).toHaveLength(1)
		expect(settled).toHaveLength(1)
		expect(settled[0]).toMatchObject({
			session_id: "sess_interrupted",
			request_id: starts[0]!.request_id,
			usage_known: true,
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_creation_5m_input_tokens: 0,
			cache_creation_1h_input_tokens: 0,
			cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
		})
	},
)
