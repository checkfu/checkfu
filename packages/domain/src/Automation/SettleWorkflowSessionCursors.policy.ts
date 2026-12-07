import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { Automation } from "./Automation.aggregate.ts"
import { automationRunId } from "./Automation.id.ts"
import {
	AutomationSessionCursors,
	SettleAutomationSessionCursors,
} from "./AutomationSessionCursors.aggregate.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "./RecordAutomationRunStarted.command.ts"
import {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "./RouteAutomationRun.command.ts"

export class SettleWorkflowSessionCursors extends Domain.Policy("SettleWorkflowSessionCursors", {
	from: Automation,
	on: [
		AutomationRunCompleted,
		AutomationRunSkipped,
		AutomationRunStarted,
		AutomationRunFailed,
		AutomationRunCancelled,
	],
}) {}

export const SettleWorkflowSessionCursorsLive = SettleWorkflowSessionCursors.toLayer(
	Effect.gen(function* () {
		const cursors = yield* AutomationSessionCursors
		return ({ source, event }) =>
			cursors
				.send(
					new SettleAutomationSessionCursors({
						automation_id: source.id,
						run_id: automationRunId(source.id, event.run),
						advance:
							event._tag !== "automation.run_failed" && event._tag !== "automation.run_cancelled",
					}),
				)
				.pipe(Effect.asVoid)
	}),
)
