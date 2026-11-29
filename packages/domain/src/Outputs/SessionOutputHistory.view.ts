import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { SessionOutputsSaved } from "./RecordSessionOutputs.command.ts"
import { SessionOutputs } from "./SessionOutputs.aggregate.ts"
import { SessionOutputsSkipped } from "./SkipSessionOutputs.command.ts"

export class SessionOutputHistory extends Domain.View("SessionOutputHistory", {
	version: 1,
	from: [SessionOutputs],
	key: SessionOutputs,
	state: Schema.Null,
	initial: null,
	events: [SessionOutputsSaved, SessionOutputsSkipped],
	evolve: {
		"session_outputs.saved": () => null,
		"session_outputs.skipped": () => null,
	},
}) {}
