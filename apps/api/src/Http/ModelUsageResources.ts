import type { SessionUsageState } from "@checkfu/domain/Usage/SessionUsage.aggregate"
import type { ModelRequestState } from "@checkfu/domain/Usage/ModelRequest.aggregate"
import { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import type { ModelRequestUsage, SessionUsage } from "@checkfu/sdk/ModelUsageLedger"
import type { ModelUsage, SessionId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"

const tokens = (
	state: typeof SessionUsageState.Type | typeof ModelRequestState.Type,
): ModelUsage => ({
	input_tokens: state.input_tokens,
	output_tokens: state.output_tokens,
	cache_read_input_tokens: state.cache_read_input_tokens,
	cache_creation_input_tokens: state.cache_creation_input_tokens,
	cache_creation: {
		ephemeral_5m_input_tokens: state.cache_creation_5m_input_tokens,
		ephemeral_1h_input_tokens: state.cache_creation_1h_input_tokens,
	},
})

export const sessionUsageResource = (
	session_id: SessionId,
	state: typeof SessionUsageState.Type,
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
	recorded_since: state.requests_started === 0 ? null : DateTime.makeUnsafe(state.recorded_since),
})

export const modelUsageResource = (
	session_id: SessionId,
	id: string,
	state: typeof ModelRequestState.Type,
): ModelRequestUsage | null => {
	if (state.status === "" || state.status === "closed" || state.session_id !== session_id) {
		return null
	}
	return {
		type: "model_request_usage",
		id,
		session_id,
		sequence: state.sequence,
		turn: state.turn,
		provider: state.provider,
		model: state.model,
		status: state.status,
		started_at: DateTime.makeUnsafe(state.started_at),
		settled_at: state.status === "settled" ? DateTime.makeUnsafe(state.settled_at) : null,
		pricing: Schema.decodeUnknownSync(ModelPricingSnapshot)(JSON.parse(state.pricing_json)),
		usage: state.usage_known ? tokens(state) : null,
		cost:
			state.cost_source === "cancelled_before_dispatch"
				? { type: "cancelled_before_dispatch", micro_usd: 0 }
				: state.cost_source === "unknown" || state.cost_micro_usd === null
					? { type: "unknown", micro_usd: null }
					: { type: state.cost_source, micro_usd: state.cost_micro_usd },
	}
}
