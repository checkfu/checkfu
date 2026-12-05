import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { AutomationRunWaitResolved, automationWaitTimer } from "./AutomationRunWait.command.ts"
import { automationCancelSignal, automationWaitSignal } from "./AutomationRunActivities.ts"
import { AutomationRunCancellationRequested } from "./AutomationRunLifecycle.command.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"
import { nodeVisitKey } from "./WorkflowLoop.ts"

export class SignalAutomationRunWait extends Domain.Policy("SignalAutomationRunWait", {
	from: AutomationRunControl,
	on: [AutomationRunWaitResolved, AutomationRunCancellationRequested],
}) {}

export const SignalAutomationRunWaitLive = SignalAutomationRunWait.toLayer(
	Effect.gen(function* () {
		const executions = yield* ExecuteAutomationRun
		const controls = yield* AutomationRunControl
		return Effect.fn(function* ({ source, event }) {
			const run = executions.get(source.id)
			if (event._tag === "automation_run.cancellation_requested") {
				yield* run.signal(automationCancelSignal, undefined)
				return
			}
			yield* run.signal(
				automationWaitSignal(nodeVisitKey(event.node, event.visit ?? 1)),
				event.resolution,
			)
			yield* controls
				.unschedule(source.id, automationWaitTimer(event.node, event.visit))
				.pipe(
					Effect.catchTag(
						["AlreadyExecuted", "AlreadyCancelled", "NotScheduled"],
						() => Effect.void,
					),
				)
		})
	}),
)
