import * as Domain from "@alchemy.run/domain"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { Session, sessionWasAdmitted } from "../Session/Session.aggregate.ts"
import { SessionNotFound } from "../Session/SessionNotFound.rejection.ts"
import { SessionNotRunning } from "../Session/SessionNotRunning.rejection.ts"
import { SessionAwaitingAction } from "../Session/SessionAwaitingAction.rejection.ts"
import { StaleTurn } from "../Session/StaleTurn.rejection.ts"
import {
	ModelRequest,
	ModelRequestAdmissionClosed,
	ModelRequestSettled,
	ModelRequestStarted,
} from "./ModelRequest.aggregate.ts"
import {
	BeginModelUsage,
	ModelUsageCapacityReached,
	ModelUsageConflict,
	ModelUsageStopped,
	ModelSpendLimitReached,
	ModelSpendUnconfirmed,
	SettleModelUsage,
} from "./RecordModelUsage.command.ts"
import {
	SessionUsage,
	UsageRequestCounted,
	UsageSettlementCounted,
} from "./SessionUsage.aggregate.ts"

export class BeginModelUsageDecision extends Domain.Decision(BeginModelUsage, {
	reads: { session: Session, usage: SessionUsage, request: ModelRequest },
	keyOf: (cmd) => ({ session: cmd.session_id, usage: cmd.session_id, request: cmd.request_id }),
	decide: ({ session, usage, request }, cmd) => {
		if (!sessionWasAdmitted(session.state)) {
			return new SessionNotFound({ session_id: session.id })
		}
		if (session.state._tag !== "Running") {
			return new SessionNotRunning({
				session_id: session.id,
				status: session.state._tag === "Idle" ? "idle" : "terminated",
			})
		}
		if (session.state.turn !== cmd.turn) {
			return new StaleTurn({
				session_id: session.id,
				active_turn: session.state.turn,
				received_turn: cmd.turn,
			})
		}
		if (session.state.interrupted) {
			return new ModelUsageStopped({ session_id: session.id })
		}
		if (session.state.paused) {
			return new SessionAwaitingAction({ session_id: session.id })
		}
		if (request.state.status !== "") {
			return request.state.status === "pending" &&
				request.state.session_id === session.id &&
				request.state.turn === cmd.turn &&
				request.state.provider === cmd.provider &&
				request.state.model === cmd.model &&
				request.state.pricing_json === cmd.pricing_json
				? []
				: new ModelUsageConflict({ request_id: request.id })
		}
		if (session.state.model_spend_stop === "budget_reached") {
			return new ModelSpendLimitReached({ session_id: session.id })
		}
		if (session.state.model_spend_stop === "budget_unavailable") {
			return new ModelSpendUnconfirmed({ session_id: session.id, reason: "unknown" })
		}
		const limit = session.state.model_spend_limit_micro_usd
		if (limit !== undefined) {
			if (usage.state.known_cost_micro_usd >= limit) {
				return new ModelSpendLimitReached({ session_id: session.id })
			}
			if (usage.state.unpriced_requests > 0) {
				return new ModelSpendUnconfirmed({ session_id: session.id, reason: "unknown" })
			}
			if (usage.state.requests_started > usage.state.requests_settled) {
				return new ModelSpendUnconfirmed({ session_id: session.id, reason: "pending" })
			}
		}
		if (usage.state.requests_started >= MAX_QUERY_INTEGER) {
			return new ModelUsageCapacityReached({ session_id: session.id })
		}
		const sequence = usage.state.requests_started + 1
		return [
			request.record(
				new ModelRequestStarted({
					session_id: session.id,
					sequence,
					turn: cmd.turn,
					provider: cmd.provider,
					model: cmd.model,
					pricing_json: cmd.pricing_json,
				}),
			),
			usage.record(new UsageRequestCounted({ sequence, request_id: request.id })),
		]
	},
	reply: (states) => ({ sequence: states.request.sequence }),
	transitions: {
		OnlyTheRunningTurnStartsARequest: ({ before, command }) =>
			before.session._tag === "Running" &&
			before.session.turn === command.turn &&
			!before.session.paused &&
			!before.session.interrupted,
		AStartedRequestBelongsToItsSession: ({ after, command }) =>
			after.request.session_id === command.session_id && after.request.turn === command.turn,
		RegistrationRetriesDoNotCountAgain: ({ before, after }) =>
			after.usage.requests_started ===
			before.usage.requests_started + (before.request.status === "" ? 1 : 0),
		OnlyConfirmedSpendBelowTheLimitStartsARequest: ({ before, after }) =>
			after.usage.requests_started === before.usage.requests_started ||
			(before.session._tag === "Running" &&
				before.session.model_spend_stop === undefined &&
				(before.session.model_spend_limit_micro_usd === undefined ||
					(before.usage.known_cost_micro_usd < before.session.model_spend_limit_micro_usd &&
						before.usage.requests_started === before.usage.requests_settled &&
						before.usage.unpriced_requests === 0))),
		TheRecordedPriceIsTheAdmittedPrice: ({ after, command }) =>
			after.request.pricing_json === command.pricing_json,
	},
}) {}

export class SettleModelUsageDecision extends Domain.Decision(SettleModelUsage, {
	reads: { usage: SessionUsage, request: ModelRequest },
	keyOf: (cmd) => ({ usage: cmd.session_id, request: cmd.request_id }),
	decide: ({ usage, request }, cmd) => {
		if (request.state.status !== "" && request.state.session_id !== usage.id) {
			return new ModelUsageConflict({ request_id: request.id })
		}
		if (request.state.status === "settled") {
			return []
		}
		if (cmd.close_unadmitted === true && cmd.cost.type !== "cancelled_before_dispatch") {
			return new ModelUsageConflict({ request_id: request.id })
		}
		if (
			cmd.cache_creation_input_tokens !==
			cmd.cache_creation_5m_input_tokens + cmd.cache_creation_1h_input_tokens
		) {
			return new ModelUsageConflict({ request_id: request.id })
		}
		if (
			(!cmd.usage_known || cmd.cost.type === "cancelled_before_dispatch") &&
			[
				cmd.input_tokens,
				cmd.output_tokens,
				cmd.cache_read_input_tokens,
				cmd.cache_creation_input_tokens,
				cmd.cache_creation_5m_input_tokens,
				cmd.cache_creation_1h_input_tokens,
			].some((count) => count !== 0)
		) {
			return new ModelUsageConflict({ request_id: request.id })
		}
		if (cmd.cost.type === "cancelled_before_dispatch" && !cmd.usage_known) {
			return new ModelUsageConflict({ request_id: request.id })
		}
		if (request.state.status === "") {
			return cmd.close_unadmitted === true
				? [request.record(new ModelRequestAdmissionClosed({ session_id: usage.id }))]
				: new ModelUsageConflict({ request_id: request.id })
		}
		if (request.state.status === "closed") {
			return cmd.close_unadmitted === true ? [] : new ModelUsageConflict({ request_id: request.id })
		}
		if (usage.state.requests_settled >= usage.state.requests_started) {
			return new ModelUsageConflict({ request_id: request.id })
		}
		if (
			usage.state.known_cost_micro_usd + (cmd.cost.micro_usd ?? 0) > MAX_QUERY_INTEGER ||
			usage.state.input_tokens + cmd.input_tokens > MAX_QUERY_INTEGER ||
			usage.state.output_tokens + cmd.output_tokens > MAX_QUERY_INTEGER ||
			usage.state.cache_read_input_tokens + cmd.cache_read_input_tokens > MAX_QUERY_INTEGER ||
			usage.state.cache_creation_input_tokens + cmd.cache_creation_input_tokens >
				MAX_QUERY_INTEGER ||
			usage.state.cache_creation_5m_input_tokens + cmd.cache_creation_5m_input_tokens >
				MAX_QUERY_INTEGER ||
			usage.state.cache_creation_1h_input_tokens + cmd.cache_creation_1h_input_tokens >
				MAX_QUERY_INTEGER
		) {
			return new ModelUsageCapacityReached({ session_id: usage.id })
		}
		return [
			request.record(
				new ModelRequestSettled({
					usage_known: cmd.usage_known,
					...(cmd.budget_targets === undefined ? {} : { budget_targets: cmd.budget_targets }),
					input_tokens: cmd.input_tokens,
					output_tokens: cmd.output_tokens,
					cache_read_input_tokens: cmd.cache_read_input_tokens,
					cache_creation_input_tokens: cmd.cache_creation_input_tokens,
					cache_creation_5m_input_tokens: cmd.cache_creation_5m_input_tokens,
					cache_creation_1h_input_tokens: cmd.cache_creation_1h_input_tokens,
					cost_micro_usd: cmd.cost.micro_usd,
					cost_source: cmd.cost.type,
				}),
			),
			usage.record(
				new UsageSettlementCounted({
					cost_micro_usd: cmd.cost.micro_usd,
					usage_known: cmd.usage_known,
					input_tokens: cmd.input_tokens,
					output_tokens: cmd.output_tokens,
					cache_read_input_tokens: cmd.cache_read_input_tokens,
					cache_creation_input_tokens: cmd.cache_creation_input_tokens,
					cache_creation_5m_input_tokens: cmd.cache_creation_5m_input_tokens,
					cache_creation_1h_input_tokens: cmd.cache_creation_1h_input_tokens,
				}),
			),
		]
	},
	transitions: {
		SettlementUsesItsOwnSession: ({ after, command }) =>
			after.request.session_id === command.session_id,
		ClosingUnadmittedRequestsDoesNotCountUsage: ({ before, after }) =>
			before.request.status !== "" ||
			(after.request.status === "closed" &&
				after.usage.requests_started === before.usage.requests_started &&
				after.usage.requests_settled === before.usage.requests_settled),
		ARequestContributesAtMostOnce: ({ before, after }) =>
			after.usage.requests_settled ===
			before.usage.requests_settled + (before.request.status === "pending" ? 1 : 0),
		ASettlementKeepsItsPricingSnapshot: ({ before, after }) =>
			after.request.pricing_json === before.request.pricing_json,
		BothOwnersRecordTheSameUsage: ({ before, after }) =>
			before.request.status !== "pending" ||
			[
				after.usage.input_tokens === before.usage.input_tokens + after.request.input_tokens,
				after.usage.output_tokens === before.usage.output_tokens + after.request.output_tokens,
				after.usage.cache_read_input_tokens ===
					before.usage.cache_read_input_tokens + after.request.cache_read_input_tokens,
				after.usage.cache_creation_input_tokens ===
					before.usage.cache_creation_input_tokens + after.request.cache_creation_input_tokens,
				after.usage.cache_creation_5m_input_tokens ===
					before.usage.cache_creation_5m_input_tokens +
						after.request.cache_creation_5m_input_tokens,
				after.usage.cache_creation_1h_input_tokens ===
					before.usage.cache_creation_1h_input_tokens +
						after.request.cache_creation_1h_input_tokens,
			].every((ok) => ok),
		KnownCostCountsTheOriginalSettlement: ({ before, after, command }) =>
			after.usage.known_cost_micro_usd ===
			before.usage.known_cost_micro_usd +
				(before.request.status === "pending" ? (command.cost.micro_usd ?? 0) : 0),
		UnknownCostRemainsVisible: ({ before, after, command }) =>
			after.usage.unpriced_requests ===
			before.usage.unpriced_requests +
				(before.request.status === "pending" && command.cost.type === "unknown" ? 1 : 0),
		UnknownTokenUsageRemainsVisible: ({ before, after, command }) =>
			after.usage.unreported_usage_requests ===
			before.usage.unreported_usage_requests +
				(before.request.status === "pending" && !command.usage_known ? 1 : 0),
	},
}) {}
