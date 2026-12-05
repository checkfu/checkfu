import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { runIsPending } from "./AutomationRunLedger.ts"
import { AutomationRunReportSettled } from "./AutomationRunLifecycle.command.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"
import {
	AutomationRunFailed,
	RecordAutomationRunFailed,
} from "./RecordAutomationRunFailed.command.ts"

export class RecordAutomationRunFailedDecision extends Domain.Decision(RecordAutomationRunFailed, {
	reads: { automation: Automation, run: AutomationRunControl },
	keyOf: (command) => ({ automation: command.automation_id, run: command.run_id }),
	decide: ({ automation, run }, cmd) => {
		if (!runIsPending(automation.state, run.state, cmd.run)) {
			return []
		}
		const {
			_tag,
			automation_id: _automationId,
			run_id: _runId,
			revision,
			error_type,
			message,
			unrecoverable,
			...report
		} = cmd
		const failed = automation.record(
			new AutomationRunFailed({ ...report, error: { type: error_type, message } }),
		)
		const settled = run.record(new AutomationRunReportSettled({}))
		return Boolean.every([
			unrecoverable,
			automation.state.status === "active",
			revision === automation.state.revision,
		])
			? [failed, automation.record(new AutomationPaused({ reason: error_type })), settled]
			: [failed, settled]
	},
	transitions: {
		OnlyAPendingRunFails: ({ before, command, events }) =>
			events.length === 0 || runIsPending(before.automation, before.run, command.run),
		AFailedRunIsSettled: ({ after, events }) =>
			events.length === 0 || after.run.report === "settled",
		AFailedRunPausesOnlyAnActiveAutomation: ({ before, after }) =>
			after.automation.status === before.automation.status ||
			Boolean.every([before.automation.status === "active", after.automation.status === "paused"]),
		AFailedRunPausesOnlyWhenUnrecoverableAtTheCurrentRevision: ({ before, after, command }) =>
			after.automation.status === before.automation.status ||
			Boolean.every([command.unrecoverable, command.revision === before.automation.revision]),
	},
}) {}
