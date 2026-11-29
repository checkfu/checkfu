import * as Domain from "@alchemy.run/domain"
import { SessionStatusRunning, UserMessage, UserMessageContent } from "./SendUserMessage.command.ts"
import { SessionId } from "./Session.id.ts"
import { PositiveInt } from "./SessionTypes.ts"

export class RecordInitialMessage extends Domain.Command("RecordInitialMessage", {
	input: {
		session_id: SessionId,
		remaining: PositiveInt,
		content: UserMessageContent,
	},
	events: [UserMessage, SessionStatusRunning],
}) {}
