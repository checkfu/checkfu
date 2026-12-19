import * as Schema from "effect/Schema"
import { NonNegativeInt } from "./ProtocolSchemas.ts"
import { MessageText } from "./SessionFields.ts"

export const PublishedTurn = Schema.Struct({
	/** 0 for an exchange imported from a conversation held before the session's first turn. */
	turn: NonNegativeInt,
	user: MessageText,
	assistant: MessageText,
})
export type PublishedTurn = typeof PublishedTurn.Type
