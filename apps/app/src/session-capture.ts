import type { JsonSessionEvent } from "@checkfu/sdk/client"
import type { IdleStopReason } from "@checkfu/sdk/Schemas"

const CAPTURES_OUTPUTS = {
	end_turn: true,
	interrupted: false,
	retries_exhausted: false,
	budget_reached: true,
	budget_unavailable: true,
	refusal: true,
	tool_limit: true,
	requires_action: false,
} satisfies Record<IdleStopReason["type"], boolean>

export const capturesOutputs = (reason: IdleStopReason["type"] | null | undefined) =>
	reason !== null && reason !== undefined && CAPTURES_OUTPUTS[reason]

export const captureTurnOf = (event: JsonSessionEvent) =>
	event.type === "session.status_idle" && capturesOutputs(event.stop_reason.type)
		? event.turn
		: undefined
