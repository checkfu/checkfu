import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { Automation } from "./Automation.aggregate.ts"
import { automationRunId } from "./Automation.id.ts"
import { automationChildSignal } from "./AutomationRunActivities.ts"
import { AutomationRunControl, parallelWorkflowChildren } from "./AutomationRunControl.aggregate.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "./RecordAutomationRunStarted.command.ts"
import {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "./RouteAutomationRun.command.ts"
import type { AutomationChildOutcome } from "./WorkflowChild.ts"

export class SignalAutomationParent extends Domain.Policy("SignalAutomationParent", {
	from: Automation,
	on: [
		AutomationRunStarted,
		AutomationRunFailed,
		AutomationRunSkipped,
		AutomationRunCompleted,
		AutomationRunCancelled,
	],
}) {}

export const SignalAutomationParentLive = SignalAutomationParent.toLayer(
	Effect.gen(function* () {
		const executions = yield* ExecuteAutomationRun
		const controls = yield* AutomationRunControl
		return Effect.fn(function* ({ event, source }) {
			const parent = event.parent
			if (parent === undefined) {
				return
			}
			const { delegation, parallel } = yield* controls.get(parent.run_id)
			const childRun = automationRunId(source.id, event.run)
			const ownsChild = delegation?.type === "child" && delegation.run_id === childRun
			const ownsBranch = parallelWorkflowChildren(parallel).some(
				({ activity, child_run_id }) => activity === parent.activity && child_run_id === childRun,
			)
			if (!ownsChild && !ownsBranch) {
				return
			}
			const signal = (value: AutomationChildOutcome) =>
				executions.get(parent.run_id).signal(automationChildSignal(parent.activity), value)
			switch (event._tag) {
				case "automation.run_started":
					return yield* signal({ status: "started", session_id: event.session_id })
				case "automation.run_failed":
					return yield* signal({ status: "failed", error: event.error.type })
				case "automation.run_skipped":
					return yield* signal({ status: "skipped" })
				case "automation.run_completed":
					return yield* signal({
						status: "succeeded",
						...(event.result === undefined ? {} : { result: event.result }),
					})
				case "automation.run_cancelled":
					return yield* signal({ status: "cancelled" })
			}
		})
	}),
)
