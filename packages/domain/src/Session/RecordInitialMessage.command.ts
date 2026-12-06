import * as Domain from "@alchemy.run/domain"
import {
	MessageImages,
	SessionStatusRunning,
	UserMessage,
	UserMessageBlocks,
} from "./SendUserMessage.command.ts"
import * as Schema from "effect/Schema"
import { SessionId } from "./Session.id.ts"
import { PositiveInt } from "./SessionTypes.ts"

export class RecordInitialMessage extends Domain.Command("RecordInitialMessage", {
	input: {
		session_id: SessionId,
		remaining: PositiveInt,
		content: UserMessageBlocks,
		images: Schema.optionalKey(MessageImages),
	},
	events: [UserMessage, SessionStatusRunning],
}) {}
