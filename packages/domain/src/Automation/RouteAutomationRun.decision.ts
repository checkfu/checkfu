import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { runIsUnrouted } from "./AutomationRunLedger.ts"
import {
	AutomationRunReportRouted,
	AutomationRunReportSettled,
} from "./AutomationRunLifecycle.command.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunRouted,
	AutomationRunSkipped,
	RouteAutomationRun,
} from "./RouteAutomationRun.command.ts"

export class RouteAutomationRunDecision extends Domain.Decision(RouteAutomationRun, {
	reads: { automation: Automation, run: AutomationRunControl },
	keyOf: (command) => ({ automation: command.automation_id, run: command.run_id }),
	decide: ({ automation, run }, cmd) => {
		if (!runIsUnrouted(automation.state, run.state, cmd.run)) {
			return []
		}
		if (cmd.verdict._tag === "Agent") {
			return [
				automation.record(new AutomationRunRouted({ run: cmd.run, steps: cmd.steps })),
				run.record(new AutomationRunReportRouted({})),
			]
		}
		const {
			_tag,
			automation_id: _automationId,
			run_id: _runId,
			revision: _revision,
			verdict: _verdict,
			...report
		} = cmd
		const settled = run.record(new AutomationRunReportSettled({}))
		if (cmd.verdict._tag === "Ended") {
			return [automation.record(new AutomationRunSkipped(report)), settled]
		}
		if (cmd.verdict._tag === "Cancelled") {
			return [automation.record(new AutomationRunCancelled(report)), settled]
		}
		if (cmd.verdict._tag === "Completed") {
			const { _tag: _kind, ...completion } = cmd.verdict
			return [automation.record(new AutomationRunCompleted({ ...report, ...completion })), settled]
		}
		const failed = automation.record(
			new AutomationRunFailed({
				...report,
				error: { type: cmd.verdict.error_type, message: cmd.verdict.message },
			}),
		)
		return Boolean.every([
			cmd.verdict.unrecoverable,
			automation.state.status === "active",
			cmd.revision === automation.state.revision,
		])
			? [
					failed,
					automation.record(new AutomationPaused({ reason: cmd.verdict.error_type })),
					settled,
				]
			: [failed, settled]
	},
	transitions: {
		ARunIsRoutedOnceAndBeforeItIsReported: ({ before, command, events }) =>
			events.length === 0 || runIsUnrouted(before.automation, before.run, command.run),
		ARoutedRunIsSettledOrClaimed: ({ after, command, events }) =>
			events.length === 0 ||
			after.run.report === (command.verdict._tag === "Agent" ? "routed" : "settled"),
		ARoutedFailurePausesOnlyWhenUnrecoverableAtTheCurrentRevision: ({ before, after, command }) =>
			after.automation.status === before.automation.status ||
			Boolean.every([
				command.verdict._tag === "Failed" && command.verdict.unrecoverable,
				before.automation.status === "active",
				after.automation.status === "paused",
				command.revision === before.automation.revision,
			]),
	},
}) {}
