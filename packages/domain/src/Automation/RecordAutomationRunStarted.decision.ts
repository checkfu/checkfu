import * as Domain from "@alchemy.run/domain"
import { Automation } from "./Automation.aggregate.ts"
import { sessionIdOfNextRun } from "./Automation.id.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { runIsPending } from "./AutomationRunLedger.ts"
import { AutomationRunReportSettled } from "./AutomationRunLifecycle.command.ts"
import {
	AutomationRunStarted,
	RecordAutomationRunStarted,
} from "./RecordAutomationRunStarted.command.ts"

export class RecordAutomationRunStartedDecision extends Domain.Decision(
	RecordAutomationRunStarted,
	{
		reads: { automation: Automation, run: AutomationRunControl },
		keyOf: (command) => ({ automation: command.automation_id, run: command.run_id }),
		decide: ({ automation, run }, cmd) => {
			if (!runIsPending(automation.state, run.state, cmd.run)) {
				return []
			}
			const { _tag, automation_id: _automationId, run_id: _runId, ...report } = cmd
			return [
				automation.record(
					new AutomationRunStarted({
						...report,
						session_id: sessionIdOfNextRun(automation.id, cmd.run - 1),
					}),
				),
				run.record(new AutomationRunReportSettled({})),
			]
		},
		transitions: {
			OnlyAPendingRunStarts: ({ before, command, events }) =>
				events.length === 0 || runIsPending(before.automation, before.run, command.run),
			AStartedRunIsSettled: ({ after, events }) =>
				events.length === 0 || after.run.report === "settled",
		},
	},
) {}
