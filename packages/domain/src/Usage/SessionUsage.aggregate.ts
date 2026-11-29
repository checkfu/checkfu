import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"
import {
	MicroUsd,
	NonNegativeInt,
	NonEmptyString,
	PositiveInt,
	TokenCounts,
	emptyTokenCounts,
} from "./UsageTypes.ts"

export class UsageRequestCounted extends Domain.Event("session_usage.request_counted", {
	sequence: PositiveInt,
	request_id: NonEmptyString,
}) {}

export class UsageSettlementCounted extends Domain.Event("session_usage.settlement_counted", {
	cost_micro_usd: Schema.NullOr(MicroUsd),
	usage_known: Schema.Boolean,
	...TokenCounts,
}) {}

export const SessionUsageState = Schema.Struct({
	requests_started: NonNegativeInt,
	requests_settled: NonNegativeInt,
	unpriced_requests: NonNegativeInt,
	unreported_usage_requests: NonNegativeInt,
	known_cost_micro_usd: MicroUsd,
	recorded_since: NonNegativeInt,
	...TokenCounts,
})

export class SessionUsage extends Domain.Aggregate("SessionUsage", {
	id: SessionId,
	state: versionedSnapshot({ current: 1, schema: SessionUsageState }),
	initial: {
		requests_started: 0,
		requests_settled: 0,
		unpriced_requests: 0,
		unreported_usage_requests: 0,
		known_cost_micro_usd: 0,
		recorded_since: 0,
		...emptyTokenCounts,
	},
	events: [UsageRequestCounted, UsageSettlementCounted],
	invariants: {
		ASettlementHasAStartedRequest: (s) => s.requests_settled <= s.requests_started,
		UnpricedRequestsAreSettled: (s) => s.unpriced_requests <= s.requests_settled,
		UnreportedUsageIsSettled: (s) => s.unreported_usage_requests <= s.requests_settled,
		CacheWritesHaveRetentionCounts: (s) =>
			s.cache_creation_input_tokens ===
			s.cache_creation_5m_input_tokens + s.cache_creation_1h_input_tokens,
	},
	transitions: {
		KnownCostNeverDecreases: ({ before, after }) =>
			after.known_cost_micro_usd >= before.known_cost_micro_usd,
		RecordingStartNeverMoves: ({ before, after }) =>
			before.requests_started === 0 || after.recorded_since === before.recorded_since,
		RequestCountsNeverDecrease: ({ before, after }) =>
			[
				after.requests_started >= before.requests_started,
				after.requests_settled >= before.requests_settled,
				after.unpriced_requests >= before.unpriced_requests,
			].every((ok) => ok),
	},
	evolve: {
		"session_usage.request_counted": (state, event, envelope) => ({
			...state,
			requests_started: event.sequence,
			recorded_since:
				state.requests_started === 0 ? DateTime.toEpochMillis(envelope.at) : state.recorded_since,
		}),
		"session_usage.settlement_counted": (state, event) => ({
			...state,
			requests_settled: state.requests_settled + 1,
			unpriced_requests: state.unpriced_requests + (event.cost_micro_usd === null ? 1 : 0),
			unreported_usage_requests: state.unreported_usage_requests + (event.usage_known ? 0 : 1),
			known_cost_micro_usd: state.known_cost_micro_usd + (event.cost_micro_usd ?? 0),
			input_tokens: state.input_tokens + event.input_tokens,
			output_tokens: state.output_tokens + event.output_tokens,
			cache_read_input_tokens: state.cache_read_input_tokens + event.cache_read_input_tokens,
			cache_creation_input_tokens:
				state.cache_creation_input_tokens + event.cache_creation_input_tokens,
			cache_creation_5m_input_tokens:
				state.cache_creation_5m_input_tokens + event.cache_creation_5m_input_tokens,
			cache_creation_1h_input_tokens:
				state.cache_creation_1h_input_tokens + event.cache_creation_1h_input_tokens,
		}),
	},
}) {}
