import * as Domain from "@alchemy.run/domain"
import { MAX_AUTOMATION_RUN_STEPS } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { AutomationRunStepRecorded, decodeRecordedSteps } from "./AutomationRunLifecycle.command.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"

export class AutomationRunProgress extends Domain.View("AutomationRunProgress", {
	version: 1,
	from: [AutomationRunControl],
	key: AutomationRunControl,
	state: Schema.Struct({ completed: NonNegativeInt }),
	initial: { completed: 0 },
	events: [AutomationRunStepRecorded],
	evolve: {
		"automation_run.step_recorded": (_state, { position }) => ({ completed: position }),
	},
}) {}

export const makeAutomationRunProgressReader = Effect.gen(function* () {
	const progress = yield* AutomationRunProgress
	return Effect.fnUntraced(function* (runId: string, completed: number) {
		if (completed === 0) {
			return []
		}
		const ref = AutomationRunControl.ref(runId)
		yield* progress.waitFor(ref, { completed: { gte: completed } }, { timeout: "10 seconds" })
		const { entries } = yield* progress.list(ref, { take: MAX_AUTOMATION_RUN_STEPS })
		return decodeRecordedSteps(entries.map(({ event }) => event.step))
	})
})
