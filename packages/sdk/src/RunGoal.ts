import * as Schema from "effect/Schema"
import { AgentId } from "./SchemaPrimitives.ts"

/** A named measure applied to future settled runs of one agent. */
export const RunGoalConfig = Schema.Struct({
	agent_id: AgentId.annotate({ description: "The agent whose runs to measure." }),
	name: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(120),
		Schema.isPattern(/\S/u, { expected: "a goal name with a non-space character" }),
	).annotate({ description: "A name for the outcome." }),
	matcher: Schema.Union([
		Schema.Struct({
			type: Schema.Literal("event"),
			event_type: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
		}),
		Schema.Struct({
			type: Schema.Literal("output"),
			path: Schema.Array(Schema.String.check(Schema.isMaxLength(128))).check(
				Schema.isMaxLength(16),
			),
			value: Schema.Union([
				Schema.String.check(Schema.isMaxLength(512)),
				Schema.Finite,
				Schema.Boolean,
				Schema.Null,
			]),
		}),
	]).annotate({
		description:
			"Match an event by event_type, such as agent.tool_use or session.error, or a valid structured output by path and exact scalar value. Path is an array of keys or decimal array indices. An empty path selects the root.",
	}),
})
/** Decoded goal configuration. */
export type RunGoalConfig = typeof RunGoalConfig.Type
