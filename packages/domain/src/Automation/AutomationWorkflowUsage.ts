import { NonNegativeInt } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep, AutomationWorkflowUsage } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const optionalRunUsage = Schema.optionalKey(
	Schema.Struct({ steps: NonNegativeInt, tool_calls: NonNegativeInt }),
)
type RunUsage = NonNullable<typeof optionalRunUsage.Type>

export const runUsage = (
	metering: true | undefined,
	steps: ReadonlyArray<AutomationRunStep> | undefined,
): { readonly workflow_usage?: RunUsage } =>
	metering === undefined
		? {}
		: {
				workflow_usage: {
					steps: steps?.length ?? 1,
					tool_calls: steps?.reduce((total, step) => total + (step.tool_calls ?? 0), 0) ?? 0,
				},
			}

export const addRunUsage = (
	total: AutomationWorkflowUsage | undefined,
	run: RunUsage,
): AutomationWorkflowUsage => ({
	metered_runs: (total?.metered_runs ?? 0) + 1,
	steps: (total?.steps ?? 0) + run.steps,
	tool_calls: (total?.tool_calls ?? 0) + run.tool_calls,
})
