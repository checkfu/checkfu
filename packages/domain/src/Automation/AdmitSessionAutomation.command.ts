import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AgentMcpToolResult, AgentMcpToolUse } from "../Session/RecordToolCall.command.ts"
import { SessionId } from "../Session/Session.id.ts"
import {
	AutomationGraphUnusable,
	AutomationLimitReached,
	AutomationScheduleUnusable,
} from "./AdmitAutomation.command.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationSlotReserved } from "./AutomationCapacity.aggregate.ts"
import { AutomationCapacityId } from "./AutomationCapacity.id.ts"
import { AutomationName, AutomationSchedule, PositiveInt } from "./AutomationTypes.ts"
import { AutomationAlreadyExists, AutomationCreated } from "./CreateAutomation.command.ts"
import { AutomationGraphText } from "./Graph.ts"
import { SessionAutomationSlotReserved } from "./SessionAutomationSlots.aggregate.ts"

export class SessionAutomationUnavailable extends Domain.Rejection("SessionAutomationUnavailable", {
	session_id: SessionId,
}) {}

export class SessionAutomationLimitReached extends Domain.Rejection(
	"SessionAutomationLimitReached",
	{
		limit: PositiveInt,
	},
) {}

export class AdmitSessionAutomation extends Domain.Command("AdmitSessionAutomation", {
	input: {
		automation_id: AutomationId,
		session_id: SessionId,
		turn: PositiveInt,
		capacity_id: AutomationCapacityId,
		name: AutomationName,
		schedule: AutomationSchedule,
		graph: AutomationGraphText,
		defer_receipt: Schema.optionalKey(Schema.Literal(true)),
	},
	events: [
		AutomationCreated,
		AutomationSlotReserved,
		SessionAutomationSlotReserved,
		AgentMcpToolUse,
		AgentMcpToolResult,
	],
	rejects: [
		AutomationAlreadyExists,
		AutomationGraphUnusable,
		AutomationLimitReached,
		AutomationScheduleUnusable,
		SessionAutomationLimitReached,
		SessionAutomationUnavailable,
	],
}) {}
