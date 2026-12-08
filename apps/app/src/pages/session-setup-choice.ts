import { Schema } from "effect"
import { Agent } from "../effect-ui/AgentReads.ts"

export const SetupChoice = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	version: Schema.Finite,
	agent: Schema.optionalKey(Agent),
})

export const SetupDraft = Schema.Literals(["clean", "edited", "saving"])

export const SessionStartIssue = Schema.Literals([
	"agent",
	"environment",
	"task",
	"options",
	"attachment",
	"resources",
	"credentials",
	"checking",
])
export type SessionStartIssue = typeof SessionStartIssue.Type
