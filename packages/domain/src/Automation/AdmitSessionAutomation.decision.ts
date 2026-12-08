import * as Domain from "@alchemy.run/domain"
import { SESSION_AUTOMATION_MCP_SERVER } from "@checkfu/sdk/Schemas"
import * as Boolean from "effect/Boolean"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"
import { Session } from "../Session/Session.aggregate.ts"
import {
	AutomationGraphUnusable,
	AutomationLimitReached,
	AutomationScheduleUnusable,
} from "./AdmitAutomation.command.ts"
import {
	AdmitSessionAutomation,
	SessionAutomationLimitReached,
	SessionAutomationUnavailable,
} from "./AdmitSessionAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import {
	AutomationCapacity,
	AutomationSlotReserved,
	MAX_LIVE_AUTOMATIONS,
} from "./AutomationCapacity.aggregate.ts"
import { AUTOMATION_CAPACITY } from "./AutomationCapacity.id.ts"
import { AutomationAlreadyExists, AutomationCreated } from "./CreateAutomation.command.ts"
import { automationScheduleFields, isUsableAutomationSchedule } from "./Schedule.ts"
import {
	sessionAutomationToolUse,
	sessionAutomationToolResult,
} from "./SessionAutomationReceipt.ts"
import { isSessionAutomationGraphText } from "./SessionAutomationGraph.ts"
import {
	MAX_SESSION_AUTOMATIONS,
	countSessionAutomationSlots,
	SessionAutomationSlotReserved,
	SessionAutomationSlots,
} from "./SessionAutomationSlots.aggregate.ts"

export class AdmitSessionAutomationDecision extends Domain.Decision(AdmitSessionAutomation, {
	reads: {
		session: Session,
		slots: SessionAutomationSlots,
		capacity: AutomationCapacity,
		automation: Automation,
	},
	keyOf: (command) => ({
		session: command.session_id,
		slots: command.session_id,
		capacity: command.capacity_id,
		automation: command.automation_id,
	}),
	decide: ({ session, slots, capacity, automation }, command) => {
		const running = session.state
		if (running._tag !== "Running") {
			return new SessionAutomationUnavailable({ session_id: session.id })
		}
		if (
			!Boolean.every([running.turn === command.turn, !running.interrupted, !slots.state.closed])
		) {
			return new SessionAutomationUnavailable({ session_id: session.id })
		}
		if (Boolean.some([automation.state.status !== "", slots.state.slots.includes(automation.id)])) {
			return new AutomationAlreadyExists({ automation_id: automation.id })
		}
		if (!slots.state.slots.includes("")) {
			return new SessionAutomationLimitReached({ limit: MAX_SESSION_AUTOMATIONS })
		}
		if (capacity.state.reserved >= MAX_LIVE_AUTOMATIONS) {
			return new AutomationLimitReached({ limit: MAX_LIVE_AUTOMATIONS })
		}
		if (!isUsableAutomationSchedule(command.schedule, command.graph)) {
			const fields = automationScheduleFields(command.schedule)
			return new AutomationScheduleUnusable({
				expression: fields.schedule_expression,
				timezone: fields.schedule_timezone,
			})
		}
		if (!isSessionAutomationGraphText(command.graph, session.id)) {
			return new AutomationGraphUnusable()
		}
		return [
			automation.record(
				new AutomationCreated({
					workspace_id: running.workspace_id,
					creator_session_id: session.id,
					...(command.defer_receipt === true ? { awaiting_session_receipt: true } : {}),
					...(capacity.id === AUTOMATION_CAPACITY ? {} : { capacity_id: capacity.id }),
					name: command.name,
					description: null,
					agent_id: "",
					agent_version: 0,
					environment_id: "",
					text: null,
					schedule: command.schedule,
					graph: command.graph,
					polling: "",
					metadata: EMPTY_RESOURCE_METADATA,
				}),
			),
			capacity.record(new AutomationSlotReserved({ automation_id: automation.id })),
			slots.record(new SessionAutomationSlotReserved({ automation_id: automation.id })),
			...(command.defer_receipt === true
				? []
				: [
						session.record(sessionAutomationToolUse(automation.id, command.name)),
						session.record(sessionAutomationToolResult(automation.id)),
					]),
		]
	},
	transitions: {
		AnOwnedAutomationUsesItsCreatingSessionWorkspace: ({ before, after, command }) =>
			before.session._tag === "Running" &&
			Boolean.every([
				before.session.turn === command.turn,
				!before.session.interrupted,
				after.automation.creator_session_id === command.session_id,
				after.automation.workspace_id === before.session.workspace_id,
			]),
		AnOwnedAutomationUsesOneSlotInEachLimit: ({ before, after }) =>
			Boolean.every([
				!before.slots.closed,
				countSessionAutomationSlots(after.slots) === countSessionAutomationSlots(before.slots) + 1,
				after.capacity.reserved === before.capacity.reserved + 1,
			]),
		AnOwnedAutomationCanOnlySendItsCreatorAFollowUp: ({ command }) =>
			isSessionAutomationGraphText(command.graph, command.session_id),
		AnOwnedAutomationRecordsItsToolReceipt: ({ command, events }) =>
			command.defer_receipt === true ||
			Boolean.every([
				events.some(
					(event) =>
						event._tag === "agent.mcp_tool_use" &&
						event.mcp_server_name === SESSION_AUTOMATION_MCP_SERVER.name &&
						event.tool_use_id === command.automation_id,
				),
				events.some(
					(event) =>
						event._tag === "agent.mcp_tool_result" &&
						event.tool_use_id === command.automation_id &&
						!event.is_error,
				),
			]),
		HostedAdmissionLeavesTheReceiptPending: ({ command, events, after }) =>
			command.defer_receipt !== true ||
			Boolean.every([
				after.automation.awaiting_session_receipt === true,
				!events.some(
					(event) => event._tag === "agent.mcp_tool_use" || event._tag === "agent.mcp_tool_result",
				),
			]),
	},
}) {}
