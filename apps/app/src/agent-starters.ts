import { draftOf } from "./agent-draft.ts"
import { starterDefinitions } from "./generated/AgentStarters.ts"

export const starters = Object.values(starterDefinitions)

export const starterDraft = (starter: (typeof starters)[number], model: string) =>
	draftOf({ ...starter, model })
