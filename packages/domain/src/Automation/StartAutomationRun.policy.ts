import * as Domain from "@alchemy.run/domain"
import type * as Policy from "@alchemy.run/domain/Policy"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { Automation } from "./Automation.aggregate.ts"
import { automationRunId } from "./Automation.id.ts"
import { makeAutomationRunExecution } from "./AutomationRunExecution.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { QueueAutomationRunExecution } from "./AutomationRunLifecycle.command.ts"
import { AutomationView } from "./AutomationView.view.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"
import { AutomationFired } from "./RunAutomation.command.ts"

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

export class StartAutomationRun extends Domain.Policy("StartAutomationRun", {
	from: AutomationView,
	on: [AutomationFired],
}) {}

type RunTrigger = Pick<Policy.TriggerOf<typeof StartAutomationRun>, "source" | "state" | "event">

const startAutomationRun = Effect.gen(function* () {
	const execution = yield* makeAutomationRunExecution
	const workflow = Option.getOrUndefined(yield* Effect.serviceOption(ExecuteAutomationRun))
	const controls = Option.getOrUndefined(yield* Effect.serviceOption(AutomationRunControl))
	return Effect.fn(function* (trigger: RunTrigger) {
		const { source, event, state } = trigger
		if (state === null) {
			return
		}
		if (
			workflow !== undefined &&
			(state.graph !== undefined || event.replay !== undefined || event.parent !== undefined)
		) {
			const run_id = automationRunId(source.id, event.run)
			if (controls !== undefined) {
				yield* controls.send(
					new QueueAutomationRunExecution({
						run_id,
						automation_id: source.id,
						trigger: event.trigger,
					}),
					{ commandId: "workflow-queued" },
				)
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

export class EnsureAutomationRunStarted extends Domain.Policy("EnsureAutomationRunStarted", {
	from: Automation,
	on: [AutomationFired],
}) {}

export const EnsureAutomationRunStartedLive = EnsureAutomationRunStarted.toLayer(
	Effect.gen(function* () {
		const views = yield* AutomationView
		const start = yield* startAutomationRun
		return Effect.fn(function* ({ source, envelope, event }) {
			yield* views
				.get(source, {
					atLeast: { stream: envelope.stream, version: envelope.seq },
				})
				.pipe(Effect.orDie)
			const page = yield* views.list(source, {
				where: { _tag: "automation.fired", run: event.run },
				take: 1,
			})
			const fired = page.entries[0]
			if (fired === undefined || fired.state === null) {
				return yield* Effect.die(
					new Error("The projected firing is missing its Automation inputs."),
				)
			}
			yield* start({ source, event, state: fired.state })
		})
	}),
)
