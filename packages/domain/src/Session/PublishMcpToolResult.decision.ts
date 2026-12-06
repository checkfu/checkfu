import * as Domain from "@alchemy.run/domain"
import { AgentMcpToolResult } from "./RecordToolCall.command.ts"
import { Session, requireOpenModelRequest } from "./Session.aggregate.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionNotRunning } from "./SessionNotRunning.rejection.ts"
import { NonEmptyString, PositiveInt, ToolResult } from "./SessionTypes.ts"
import { StaleTurn } from "./StaleTurn.rejection.ts"
import { McpToolResultPublished, ToolConfirmation } from "./ToolConfirmation.aggregate.ts"
import type { ToolConfirmationState } from "./ToolConfirmation.aggregate.ts"
import { ToolConfirmationId } from "./ToolConfirmation.id.ts"
import { UnknownModelRequest } from "./UnknownModelRequest.rejection.ts"

export class PublishMcpToolResult extends Domain.Command("PublishMcpToolResult", {
	input: {
		session_id: SessionId,
		confirmation_id: ToolConfirmationId,
		turn: PositiveInt,
		model_request_start_id: NonEmptyString,
		result: ToolResult,
	},
	events: [McpToolResultPublished, AgentMcpToolResult],
	rejects: [SessionNotFound, SessionNotRunning, StaleTurn, UnknownModelRequest],
}) {}

export const canPublishMcpResult = (
	call: ToolConfirmationState,
	command: PublishMcpToolResult,
): boolean =>
	command.result.mcp === true &&
	call.session_id === command.session_id &&
	call.tool_use_id === command.result.tool_use_id &&
	call.turn === command.turn &&
	call.awaits === "confirmation" &&
	(call.status === "allowed" || call.status === "denied")

export class PublishMcpToolResultDecision extends Domain.Decision(PublishMcpToolResult, {
	reads: { call: ToolConfirmation, session: Session },
	keyOf: (cmd) => ({
		call: cmd.confirmation_id,
		session: cmd.session_id,
	}),
	decide: ({ call, session }, cmd) => {
		const active = requireOpenModelRequest(
			session.state,
			session.id,
			cmd.turn,
			cmd.model_request_start_id,
		)
		if (active._tag !== "Running") {
			return active
		}
		if (call.state.mcp_result_published !== false || !canPublishMcpResult(call.state, cmd)) {
			return []
		}
		const result = cmd.result
		return [
			call.record(new McpToolResultPublished()),
			session.record(
				new AgentMcpToolResult({
					tool_use_id: result.tool_use_id,
					content: result.content,
					is_error: result.is_error,
					...(result.truncated === true ? { truncated: true as const } : {}),
					...(result.unconfirmed === true ? { unconfirmed: true as const } : {}),
					...(result.rejected === undefined ? {} : { rejected: result.rejected }),
					...(result.subagent_id === undefined ? {} : { subagent_id: result.subagent_id }),
				}),
			),
		]
	},
	transitions: {
		OnlyTheAuthorizedCallPublishesAResult: ({ before, after, command, events }) =>
			events.length === 0 ||
			[
				before.call.mcp_result_published === false,
				before.call.session_id === command.session_id,
				before.call.tool_use_id === command.result.tool_use_id,
				before.call.turn === command.turn,
				before.call.awaits === "confirmation",
				before.call.status === "allowed" || before.call.status === "denied",
				command.result.mcp === true,
				before.session._tag === "Running" &&
					before.session.open_model_request_id === command.model_request_start_id &&
					before.session.turn === command.turn,
				after.call.mcp_result_published === true,
			].every((ok) => ok),
	},
}) {}
