import * as Schema from "effect/Schema"
import { SessionRuntime } from "./SessionRuntime.ts"
import * as Domain from "@alchemy.run/domain"
import { SessionStatusIdle, SpanModelRequestEnd } from "./CommitModelReply.command.ts"
import { SessionStatusRunning } from "./SendUserMessage.command.ts"
import { SessionId } from "./Session.id.ts"
import { ErrorMessage, ErrorType, PositiveInt, SessionEventFields } from "./SessionTypes.ts"

export class SessionErrorEvent extends Domain.Event(
	"session.error",
	SessionEventFields["session.error"],
) {}

export class TurnAbandoned extends Domain.Event("turn.abandoned", {
	turn: PositiveInt,
	runtime: Schema.optionalKey(SessionRuntime),
}) {}

export class AbandonTurn extends Domain.Command("AbandonTurn", {
	input: {
		session_id: SessionId,
		turn: PositiveInt,
		segment: PositiveInt,
		error_type: ErrorType,
		message: ErrorMessage,
	},
	events: [
		SpanModelRequestEnd,
		SessionErrorEvent,
		TurnAbandoned,
		SessionStatusIdle,
		SessionStatusRunning,
	],
	rejects: [],
}) {}
