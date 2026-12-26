import { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import type { ModelRequestUsage, SessionUsage } from "@checkfu/sdk/ModelUsageLedger"
import type { ModelUsage, SessionId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type {
	CachedTokens,
	SessionModelRequestPageItem,
	SessionUsageSummaryRecord,
} from "../Session/SessionRuntimeStore.ts"

const decodePricing = Schema.decodeUnknownOption(ModelPricingSnapshot)

const DEFAULT_PRICING: ModelPricingSnapshot = {
	type: "unknown",
	reason: "price_unavailable",
}

const parsePricing = (raw: string): ModelPricingSnapshot => {
	try {
		return Option.getOrElse(decodePricing(JSON.parse(raw)), () => DEFAULT_PRICING)
	} catch {
		return DEFAULT_PRICING
	}
}

// A session object still on the release before this one counts no cached tokens.
const tokens = (
	state: Partial<CachedTokens> & { readonly input_tokens: number; readonly output_tokens: number },
): ModelUsage => ({
	input_tokens: state.input_tokens,
	output_tokens: state.output_tokens,
	cache_read_input_tokens: state.cache_read_tokens ?? 0,
	cache_creation_input_tokens:
		(state.cache_write_5m_tokens ?? 0) + (state.cache_write_1h_tokens ?? 0),
	cache_creation: {
		ephemeral_5m_input_tokens: state.cache_write_5m_tokens ?? 0,
		ephemeral_1h_input_tokens: state.cache_write_1h_tokens ?? 0,
	},
})

export const sessionUsageResource = (
	session_id: SessionId,
	state: SessionUsageSummaryRecord,
): SessionUsage => ({
	type: "session_usage",
	scope: "recorded_requests",
	session_id,
	requests_started: state.requests_started,
	requests_settled: state.requests_settled,
	unpriced_requests: state.unpriced_requests,
	unreported_usage_requests: state.unreported_usage_requests,
	known_cost_micro_usd:
		state.requests_settled > state.unpriced_requests ? state.known_cost_micro_usd : null,
	recorded_usage: tokens(state),
	recorded_since:
		state.requests_started === 0 || state.recorded_since === 0
			? null
			: DateTime.makeUnsafe(state.recorded_since),
})

export const modelUsageResource = (
	session_id: SessionId,
	state: SessionModelRequestPageItem,
): ModelRequestUsage => {
	const pricing = parsePricing(state.pricing_json)
	const settled = state.status !== "started"
	const cancelled = state.status === "failed"
	// A price without tokens is the provider's own total, or the 0 of a request that it refused and charges nothing for.
	const usageKnown =
		state.input_tokens + state.output_tokens + state.total_tokens > 0 ||
		(state.priced && !state.cost_reported)
	return {
		type: "model_request_usage",
		id: state.request_id,
		session_id,
		sequence: state.seq,
		turn: state.turn,
		provider: state.provider,
		model: state.model,
		status: settled ? "settled" : "pending",
		started_at: DateTime.makeUnsafe(state.started_at),
		settled_at: settled && state.settled_at !== null ? DateTime.makeUnsafe(state.settled_at) : null,
		pricing,
		usage: cancelled || (settled && usageKnown) ? tokens(state) : null,
		cost: cancelled
			? { type: "cancelled_before_dispatch", micro_usd: 0 }
			: settled && state.priced
				? {
						type: state.cost_reported ? "provider_reported" : "catalog_estimate",
						micro_usd: state.cost_micro_usd,
					}
				: { type: "unknown", micro_usd: null },
	}
}
