import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { automationRunId } from "./Automation.id.ts"
import {
	makeAutomationRunExecution,
	resolveAutomationRunJudgment,
} from "./AutomationRunExecution.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { QueueAutomationRunExecution } from "./AutomationRunLifecycle.command.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"
import {
	ensureAutomationRunStarted,
	EnsureAutomationRunStarted,
	StartAutomationRun,
} from "./StartAutomationRun.ts"
import type { RunTrigger } from "./StartAutomationRun.ts"
import { WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE } from "./WorkflowRecoveryInputs.ts"

export { EnsureAutomationRunStarted, StartAutomationRun } from "./StartAutomationRun.ts"

export {
	AGENT_UNAVAILABLE,
	AGENT_UNAVAILABLE_MESSAGE,
	ENVIRONMENT_UNAVAILABLE,
	ENVIRONMENT_UNAVAILABLE_MESSAGE,
	RESOURCE_UNAVAILABLE,
	RESOURCE_UNAVAILABLE_MESSAGE,
	SESSION_CONFLICT,
	SESSION_CONFLICT_MESSAGE,
} from "./AutomationRunExecution.ts"

const startAutomationRun = Effect.gen(function* () {
	const judgment = yield* resolveAutomationRunJudgment
	const execution = yield* makeAutomationRunExecution(judgment)
	const workflow = Option.getOrUndefined(yield* Effect.serviceOption(ExecuteAutomationRun))
	const controls = Option.getOrUndefined(yield* Effect.serviceOption(AutomationRunControl))
	return Effect.fn(function* (trigger: RunTrigger) {
		const { source, event, state } = trigger
		if (state === null) {
			return
		}
		if (event.recovery !== undefined && workflow === undefined) {
			yield* execution.execute(trigger, WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE)
			return
		}
		if (
			workflow !== undefined &&
			(state.graph !== undefined ||
				event.replay !== undefined ||
				event.recovery !== undefined ||
				event.parent !== undefined)
		) {
			const run_id = automationRunId(source.id, event.run)
			if (controls !== undefined) {
				yield* controls
					.send(
						new QueueAutomationRunExecution({
							run_id,
							automation_id: source.id,
							trigger: event.trigger,
						}),
						{ commandId: "workflow-queued" },
					)
					.pipe(Effect.catchTag("CommandIdReused", Effect.die))
			}
			yield* workflow.start(run_id, {
				automation_id: source.id,
				snapshot: state,
				firing: event,
			})
			return
		}
		yield* execution.execute(trigger)
	})
})

export const StartAutomationRunLive = StartAutomationRun.toLayer(startAutomationRun)

export const EnsureAutomationRunStartedLive = EnsureAutomationRunStarted.toLayer(
	ensureAutomationRunStarted(startAutomationRun),
)
