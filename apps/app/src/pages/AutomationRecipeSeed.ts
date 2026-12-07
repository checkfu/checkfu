import { Schema } from "effect"

export const AutomationRecipeSeed = Schema.Struct({
	name: Schema.String,
	agent: Schema.String,
	environment: Schema.String,
	prompt: Schema.String,
	expression: Schema.String,
	timezone: Schema.String,
	plan: Schema.JsonObject,
})
