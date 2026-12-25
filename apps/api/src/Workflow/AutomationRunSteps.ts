import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type { AutomationClientService } from "./AutomationClient.ts"
import { parseRunProgress } from "./AutomationRunRecords.ts"
import type { StoredRunProgress } from "./AutomationRunRecords.ts"

/** The inline paths that recorded steps joined, without those an earlier run did. */
const branchesOf = (steps: ReadonlyArray<AutomationRunStep>): ReadonlyArray<string> =>
	steps.flatMap(({ branch_runs, reused_branches }) =>
		Object.entries(branch_runs ?? {}).flatMap(([name, id]) =>
			id.startsWith("wfbranch_") && reused_branches?.includes(name) !== true ? [id] : [],
		),
	)

/** The steps of those paths, and of the paths they joined. */
export const readInlineBranchSteps = (
	automations: AutomationClientService,
	steps: ReadonlyArray<AutomationRunStep>,
	embedded: StoredRunProgress["branch_steps"] = {},
): Effect.Effect<ReadonlyArray<AutomationRunStep>> =>
	Effect.gen(function* () {
		const known = new Map(Object.entries(embedded))
		const pending = new Set(branchesOf(steps))
		const found: Array<AutomationRunStep> = []
		for (const id of pending) {
			let branchSteps = known.get(id)
			if (branchSteps === undefined) {
				const progress = parseRunProgress(
					(yield* automations.forRun(id).getDetails()).progress_json,
				)
				branchSteps = progress.steps
				for (const [nested, nestedSteps] of Object.entries(progress.branch_steps ?? {})) {
					if (!known.has(nested)) {
						known.set(nested, nestedSteps)
					}
				}
			}
			found.push(...branchSteps)
			for (const nested of branchesOf(branchSteps)) {
				pending.add(nested)
			}
		}
		return found
	})
