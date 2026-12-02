import * as Domain from "@alchemy.run/domain"
import { SessionModelSpendLimit } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import { PositiveInt } from "./SessionTypes.ts"

export const sessionModelSpendLimitFields = {
	model_spend_limit_micro_usd: Schema.optionalKey(SessionModelSpendLimit),
}

export const sessionModelSpendLimitOf = ({
	model_spend_limit_micro_usd,
}: {
	readonly model_spend_limit_micro_usd?: number
}) => (model_spend_limit_micro_usd === undefined ? {} : { model_spend_limit_micro_usd })

const Limit = Schema.NullOr(SessionModelSpendLimit)

export class SessionModelSpendLimitChanged extends Domain.Event(
	"session.model_spend_limit_changed",
	{
		limit_micro_usd: Limit,
	},
) {}

export const ModelSpendStopReason = Schema.Literals(["budget_reached", "budget_unavailable"])

export class SessionModelSpendBlocked extends Domain.Event("session.model_spend_blocked", {
	turn: PositiveInt,
	reason: ModelSpendStopReason,
}) {}

export class MarkSessionModelSpendBlocked extends Domain.Command("MarkSessionModelSpendBlocked", {
	input: { session_id: SessionId, turn: PositiveInt, reason: ModelSpendStopReason },
	events: [SessionModelSpendBlocked],
	rejects: [],
}) {}

export class SetSessionModelSpendLimit extends Domain.Command("SetSessionModelSpendLimit", {
	input: { session_id: SessionId, limit_micro_usd: Limit },
	events: [SessionModelSpendLimitChanged],
	rejects: [SessionNotFound, SessionTerminated],
}) {}
