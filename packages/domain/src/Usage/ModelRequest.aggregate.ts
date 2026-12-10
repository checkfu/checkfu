import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { BudgetId } from "../Budgets/Budget.id.ts"
import { SessionId } from "../Session/Session.id.ts"
import {
	MicroUsd,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
	UsageJson,
	TokenCounts,
	emptyTokenCounts,
} from "./UsageTypes.ts"

export class ModelRequestStarted extends Domain.Event("model_request.started", {
	session_id: SessionId,
	sequence: PositiveInt,
	turn: PositiveInt,
	provider: NonEmptyString,
	model: NonEmptyString,
	pricing_json: UsageJson,
}) {}

export class ModelRequestAdmissionClosed extends Domain.Event("model_request.admission_closed", {
	session_id: SessionId,
}) {}

export const MAX_SETTLEMENT_BUDGETS = 100
export const BudgetSettlementTargets = Schema.Array(BudgetId).check(
	Schema.isMaxLength(MAX_SETTLEMENT_BUDGETS),
)

export class ModelRequestSettled extends Domain.Event("model_request.settled", {
	usage_known: Schema.Boolean,
	budget_targets: Schema.optionalKey(BudgetSettlementTargets),
	...TokenCounts,
	cost_micro_usd: Schema.NullOr(MicroUsd),
	cost_source: Schema.Literals([
		"catalog_estimate",
		"provider_reported",
		"unknown",
		"cancelled_before_dispatch",
	]),
}) {}

export const ModelRequestState = Schema.Struct({
	status: Schema.Literals(["", "closed", "pending", "settled"]),
	session_id: Schema.String,
	sequence: NonNegativeInt,
	turn: NonNegativeInt,
	provider: Schema.String,
	model: Schema.String,
	pricing_json: Schema.String,
	usage_known: Schema.Boolean,
	budget_targets: Schema.optionalKey(BudgetSettlementTargets),
	...TokenCounts,
	cost_micro_usd: Schema.NullOr(MicroUsd),
	cost_source: Schema.Literals([
		"catalog_estimate",
		"provider_reported",
		"unknown",
		"cancelled_before_dispatch",
	]),
	started_at: NonNegativeInt,
	settled_at: NonNegativeInt,
})

export class ModelRequest extends Domain.Aggregate("ModelRequest", {
	id: NonEmptyString,
	state: versionedSnapshot({ current: 1, schema: ModelRequestState }),
	initial: {
		status: "",
		session_id: "",
		sequence: 0,
		turn: 0,
		provider: "",
		model: "",
		pricing_json: "",
		usage_known: false,
		...emptyTokenCounts,
		cost_micro_usd: null,
		cost_source: "unknown",
		started_at: 0,
		settled_at: 0,
	},
	events: [ModelRequestStarted, ModelRequestAdmissionClosed, ModelRequestSettled],
	invariants: {
		UninitializedRequestsHaveNoOwnerOrSequence: (s) =>
			s.status !== "" || (s.session_id === "" && s.sequence === 0 && s.turn === 0),
		ARecordedRequestHasItsOwnerAndPricing: (s) =>
			s.status === "" ||
			s.status === "closed" ||
			[s.session_id !== "", s.sequence > 0, s.turn > 0, s.pricing_json !== ""].every((ok) => ok),
		ClosedAdmissionHasAnOwnerAndNoRequestSequence: (s) =>
			s.status !== "closed" || (s.session_id !== "" && s.sequence === 0 && s.turn === 0),
		OnlyASettledRequestHasKnownUsage: (s) => s.status === "settled" || !s.usage_known,
		UnknownUsageHasNoAssumedTokens: (s) =>
			s.usage_known ||
			[
				s.input_tokens,
				s.output_tokens,
				s.cache_read_input_tokens,
				s.cache_creation_input_tokens,
				s.cache_creation_5m_input_tokens,
				s.cache_creation_1h_input_tokens,
			].every((count) => count === 0),
		UnknownCostIsNotZero: (s) => (s.cost_source === "unknown") === (s.cost_micro_usd === null),
		CancelledBeforeDispatchHasZeroUsageAndCost: (s) =>
			s.cost_source !== "cancelled_before_dispatch" ||
			[
				s.status === "settled",
				s.usage_known,
				s.cost_micro_usd === 0,
				s.input_tokens === 0,
				s.output_tokens === 0,
				s.cache_read_input_tokens === 0,
				s.cache_creation_input_tokens === 0,
				s.cache_creation_5m_input_tokens === 0,
				s.cache_creation_1h_input_tokens === 0,
			].every((ok) => ok),
		CacheWritesHaveRetentionCounts: (s) =>
			s.cache_creation_input_tokens ===
			s.cache_creation_5m_input_tokens + s.cache_creation_1h_input_tokens,
	},
	transitions: {
		ClosedAdmissionCannotStart: ({ before, after }) =>
			before.status !== "closed" || after.status === "closed",
		TheOwnerAndRequestSequenceNeverChange: ({ before, after }) =>
			before.status === "" ||
			[after.session_id === before.session_id, after.sequence === before.sequence].every(
				(ok) => ok,
			),
		PricingNeverChangesAfterTheRequestStarts: ({ before, after }) =>
			before.status === "" || after.pricing_json === before.pricing_json,
		SettledUsageNeverChanges: ({ before, after }) =>
			before.status !== "settled" ||
			[
				after.status === "settled",
				after.usage_known === before.usage_known,
				after.input_tokens === before.input_tokens,
				after.output_tokens === before.output_tokens,
				after.cache_read_input_tokens === before.cache_read_input_tokens,
				after.cache_creation_input_tokens === before.cache_creation_input_tokens,
				after.cache_creation_5m_input_tokens === before.cache_creation_5m_input_tokens,
				after.cache_creation_1h_input_tokens === before.cache_creation_1h_input_tokens,
				after.cost_micro_usd === before.cost_micro_usd,
				after.cost_source === before.cost_source,
			].every((ok) => ok),
	},
	evolve: {
		"model_request.admission_closed": (state, event) =>
			state.status !== ""
				? state
				: { ...state, status: "closed" as const, session_id: event.session_id },
		"model_request.started": (state, event, envelope) =>
			state.status !== ""
				? state
				: {
						...state,
						status: "pending" as const,
						session_id: event.session_id,
						sequence: event.sequence,
						turn: event.turn,
						provider: event.provider,
						model: event.model,
						pricing_json: event.pricing_json,
						started_at: DateTime.toEpochMillis(envelope.at),
					},
		"model_request.settled": (state, event, envelope) =>
			state.status !== "pending"
				? state
				: {
						...state,
						status: "settled" as const,
						usage_known: event.usage_known,
						...(event.budget_targets === undefined ? {} : { budget_targets: event.budget_targets }),
						input_tokens: event.input_tokens,
						output_tokens: event.output_tokens,
						cache_read_input_tokens: event.cache_read_input_tokens,
						cache_creation_input_tokens: event.cache_creation_input_tokens,
						cache_creation_5m_input_tokens: event.cache_creation_5m_input_tokens,
						cache_creation_1h_input_tokens: event.cache_creation_1h_input_tokens,
						cost_micro_usd: event.cost_micro_usd,
						cost_source: event.cost_source,
						settled_at: DateTime.toEpochMillis(envelope.at),
					},
	},
}) {}
