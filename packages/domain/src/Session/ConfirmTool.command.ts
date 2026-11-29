import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { PendingToolAnswersChanged, TurnContinued } from "./PauseTurn.command.ts"
import { SessionStatusRunning } from "./SendUserMessage.command.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import {
	DenyMessage,
	ResourceId,
	SessionEventFields,
	ToolConfirmationResult,
} from "./SessionTypes.ts"
import { ToolConfirmationAnswered } from "./ToolConfirmation.aggregate.ts"
import { ToolConfirmationId } from "./ToolConfirmation.id.ts"
import { ToolConfirmationNotPending } from "./ToolConfirmationNotPending.rejection.ts"

export class UserToolConfirmation extends Domain.Event("user.tool_confirmation", {
	...SessionEventFields["user.tool_confirmation"],
	processed_at: Schema.DateTimeUtc,
}) {}

export class ConfirmTool extends Domain.Command("ConfirmTool", {
	input: {
		session_id: SessionId,
		confirmation_id: ToolConfirmationId,
		tool_use_id: ResourceId,
		result: ToolConfirmationResult,
		deny_message: DenyMessage,
	},
	events: [
		ToolConfirmationAnswered,
		UserToolConfirmation,
		PendingToolAnswersChanged,
		SessionStatusRunning,
		TurnContinued,
	],
	rejects: [SessionNotFound, SessionTerminated, ToolConfirmationNotPending],
}) {}
