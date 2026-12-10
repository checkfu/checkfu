import * as Domain from "@alchemy.run/domain"
import {
	beginModelUsageInput as harnessBeginModelUsageInput,
	settleModelUsageInput as harnessSettleModelUsageInput,
} from "@checkfu/harnesses/usage"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"
import { SessionNotFound } from "../Session/SessionNotFound.rejection.ts"
import { SessionNotRunning } from "../Session/SessionNotRunning.rejection.ts"
import { SessionAwaitingAction } from "../Session/SessionAwaitingAction.rejection.ts"
import { StaleTurn } from "../Session/StaleTurn.rejection.ts"
import {
	BudgetSettlementTargets,
	ModelRequestAdmissionClosed,
	ModelRequestSettled,
	ModelRequestStarted,
} from "./ModelRequest.aggregate.ts"
import { UsageRequestCounted, UsageSettlementCounted } from "./SessionUsage.aggregate.ts"
import { NonEmptyString, PositiveInt } from "./UsageTypes.ts"

export class ModelUsageConflict extends Domain.Rejection(
	"ModelUsageConflict",
	{ request_id: NonEmptyString },
	{ httpApiStatus: 409, description: "The model request does not match its usage receipt." },
) {}

export class ModelUsageCapacityReached extends Domain.Rejection(
	"ModelUsageCapacityReached",
	{ session_id: SessionId },
	{ httpApiStatus: 409, description: "Usage recording reached its supported numeric range." },
) {}

export class ModelUsageStopped extends Domain.Rejection(
	"ModelUsageStopped",
	{ session_id: SessionId },
	{ httpApiStatus: 409, description: "The interrupted turn cannot start another model request." },
) {}

export class ModelSpendLimitReached extends Domain.Rejection(
	"ModelSpendLimitReached",
	{ session_id: SessionId },
	{ httpApiStatus: 409, description: "This session reached its model spend limit." },
) {}

export class ModelSpendUnconfirmed extends Domain.Rejection(
	"ModelSpendUnconfirmed",
	{ session_id: SessionId, reason: Schema.Literals(["pending", "unknown"]) },
	{
		httpApiStatus: 409,
		description: "This session has a model request whose cost is unconfirmed.",
	},
) {}

export const beginModelUsageInput = {
	...harnessBeginModelUsageInput,
	session_id: SessionId,
}

export const settleModelUsageInput = {
	...harnessSettleModelUsageInput,
	session_id: SessionId,
}

export class BeginModelUsage extends Domain.Command("BeginModelUsage", {
	input: beginModelUsageInput,
	events: [ModelRequestStarted, UsageRequestCounted],
	rejects: [
		SessionNotFound,
		SessionNotRunning,
		SessionAwaitingAction,
		StaleTurn,
		ModelUsageStopped,
		ModelSpendLimitReached,
		ModelSpendUnconfirmed,
		ModelUsageConflict,
		ModelUsageCapacityReached,
	],
	reply: { sequence: PositiveInt },
}) {}

export class SettleModelUsage extends Domain.Command("SettleModelUsage", {
	input: { ...settleModelUsageInput, budget_targets: Schema.optionalKey(BudgetSettlementTargets) },
	events: [ModelRequestAdmissionClosed, ModelRequestSettled, UsageSettlementCounted],
	rejects: [ModelUsageConflict, ModelUsageCapacityReached],
}) {}
