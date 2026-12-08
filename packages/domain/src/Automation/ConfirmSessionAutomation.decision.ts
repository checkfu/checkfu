import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import { AgentMcpToolResult, AgentMcpToolUse } from "../Session/RecordToolCall.command.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { SessionId } from "../Session/Session.id.ts"
import { SessionAutomationUnavailable } from "./AdmitSessionAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationName } from "./AutomationTypes.ts"
import {
	SessionAutomationReceiptConfirmed,
	sessionAutomationToolResult,
	sessionAutomationToolUse,
} from "./SessionAutomationReceipt.ts"
import { SessionAutomationSlots } from "./SessionAutomationSlots.aggregate.ts"

export class ConfirmSessionAutomation extends Domain.Command("ConfirmSessionAutomation", {
	input: {
		automation_id: AutomationId,
		session_id: SessionId,
		name: AutomationName,
	},
	events: [SessionAutomationReceiptConfirmed, AgentMcpToolUse, AgentMcpToolResult],
	rejects: [SessionAutomationUnavailable],
}) {}

export class ConfirmSessionAutomationDecision extends Domain.Decision(ConfirmSessionAutomation, {
	reads: { session: Session, slots: SessionAutomationSlots, automation: Automation },
	keyOf: ({ session_id, automation_id }) => ({
		session: session_id,
		slots: session_id,
		automation: automation_id,
	}),
	decide: ({ session, slots, automation }, { name }) => {
		const parent = session.state
		if (parent._tag !== "Running" && parent._tag !== "Idle") {
			return new SessionAutomationUnavailable({ session_id: session.id })
		}
		if (
			!Boolean.every([
				automation.state.creator_session_id === session.id,
				automation.state.status !== "",
				automation.state.status !== "archived",
				automation.state.workspace_id === parent.workspace_id,
				!slots.state.closed,
				slots.state.slots.includes(automation.id),
			])
		) {
			return new SessionAutomationUnavailable({ session_id: session.id })
		}
		if (automation.state.awaiting_session_receipt !== true) {
			return []
		}
		return [
			automation.record(new SessionAutomationReceiptConfirmed({})),
			session.record(sessionAutomationToolUse(automation.id, name)),
			session.record(sessionAutomationToolResult(automation.id)),
		]
	},
	transitions: {
		OnlyAnOwnedPendingFollowUpCanPublishItsReceipt: ({ before, after, command, events }) => {
			if (events.length === 0) {
				return true
			}
			const parent = before.session
			if (parent._tag !== "Running" && parent._tag !== "Idle") {
				return false
			}
			return Boolean.every([
				before.automation.awaiting_session_receipt === true,
				before.automation.creator_session_id === command.session_id,
				before.automation.workspace_id === parent.workspace_id,
				before.automation.status !== "",
				before.automation.status !== "archived",
				!before.slots.closed,
				before.slots.slots.includes(command.automation_id),
				after.automation.awaiting_session_receipt === false,
				events.length === 3,
				events.some(
					(event) =>
						event._tag === "agent.mcp_tool_use" && event.tool_use_id === command.automation_id,
				),
				events.some(
					(event) =>
						event._tag === "agent.mcp_tool_result" &&
						event.tool_use_id === command.automation_id &&
						!event.is_error,
				),
			])
		},
	},
}) {}
