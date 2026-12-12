import * as Schema from "effect/Schema"
import { MessageText, PositiveInt } from "./SessionFields.ts"

export const PublishedTurn = Schema.Struct({
	turn: PositiveInt,
	user: MessageText,
	assistant: MessageText,
})
export type PublishedTurn = typeof PublishedTurn.Type
