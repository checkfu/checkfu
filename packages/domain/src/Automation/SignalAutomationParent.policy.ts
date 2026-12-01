import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { automationChildSignal } from "./AutomationRunActivities.ts"
import { AutomationRunView } from "./AutomationRunView.view.ts"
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
	from: AutomationRunView,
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
		return ({ event }) => {
			const parent = event.parent
			if (parent === undefined) {
				return Effect.void
			}
			const signal = (value: AutomationChildOutcome) =>
				executions.get(parent.run_id).signal(automationChildSignal(parent.activity), value)
			switch (event._tag) {
				case "automation.run_started":
					return signal({ status: "started", session_id: event.session_id })
				case "automation.run_failed":
					return signal({ status: "failed", error: event.error.type })
				case "automation.run_skipped":
					return signal({ status: "skipped" })
				case "automation.run_completed":
					return signal({
						status: "succeeded",
						...(event.result === undefined ? {} : { result: event.result }),
					})
				case "automation.run_cancelled":
					return signal({ status: "cancelled" })
			}
		}
	}),
)
