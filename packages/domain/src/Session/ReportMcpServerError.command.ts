import * as Domain from "@alchemy.run/domain"
import { McpServerName } from "@checkfu/sdk/Schemas"
import { SessionErrorEvent } from "./AbandonTurn.command.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionNotRunning } from "./SessionNotRunning.rejection.ts"
import { ErrorMessage, ErrorType, PositiveInt } from "./SessionTypes.ts"
import { StaleTurn } from "./StaleTurn.rejection.ts"

export class ReportMcpServerError extends Domain.Command("ReportMcpServerError", {
	input: {
		session_id: SessionId,
		turn: PositiveInt,
		mcp_server_name: McpServerName,
		error_type: ErrorType,
		message: ErrorMessage,
	},
	events: [SessionErrorEvent],
	rejects: [SessionNotFound, SessionNotRunning, StaleTurn],
}) {}
