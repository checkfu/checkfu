import * as Schema from "effect/Schema"
import { Actor, SessionId, AgentId } from "./SchemaPrimitives.ts"

/** Sources a workspace explicitly grants to one reader session for one actor. */
export const HistoryStoreConfig = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
		description: "History store name.",
	}),
	description: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(500)).annotate({
			description: "What this store shares.",
		}),
	),
	actor: Actor,
	members: Schema.Array(
		Schema.Union([
			Schema.Struct({ type: Schema.Literal("session"), id: SessionId }),
			Schema.Struct({ type: Schema.Literal("agent"), id: AgentId }),
		]),
	)
		.check(Schema.isMinLength(1), Schema.isMaxLength(50))
		.annotate({ description: "One to 50 sources, each with a type (agent or session) and id." }),
})
/** Settings of an actor-scoped history store. */
export type HistoryStoreConfig = typeof HistoryStoreConfig.Type
