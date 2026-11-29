import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { SessionStatusRunning, UserMessage, UserMessageContent } from "./SendUserMessage.command.ts"
import { SessionId } from "./Session.id.ts"
import { MessageText, PositiveInt } from "./SessionTypes.ts"

export class RecordInitialMessage extends Domain.Command("RecordInitialMessage", {
	input: {
		session_id: SessionId,
		remaining: PositiveInt,
		text: MessageText,
		content: Schema.optionalKey(UserMessageContent),
	},
	events: [UserMessage, SessionStatusRunning],
}) {}
