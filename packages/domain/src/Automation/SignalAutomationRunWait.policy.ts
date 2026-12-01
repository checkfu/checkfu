import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { AutomationRunWaitResolved } from "./AutomationRunWait.command.ts"
import { automationWaitSignal } from "./AutomationRunActivities.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"

export class SignalAutomationRunWait extends Domain.Policy("SignalAutomationRunWait", {
	from: AutomationRunControl,
	on: [AutomationRunWaitResolved],
}) {}

export const SignalAutomationRunWaitLive = SignalAutomationRunWait.toLayer(
	Effect.gen(function* () {
		const executions = yield* ExecuteAutomationRun
		return ({ source, event }) =>
			executions.get(source.id).signal(automationWaitSignal(event.node), event.resolution)
	}),
)
