import { AutomationRunStep } from "@checkfu/sdk/AutomationRuns"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AutomationDecisionFeedback } from "./AutomationDecisionFeedback.ts"
import { automationPathMap } from "./AutomationWorkflowMap.ts"
import { automationTrace } from "./AutomationWorkflowTrace.ts"

export const AutomationRunPath = Html.component({
	name: "AutomationRunPath",
	props: Schema.Struct({
		automation: Schema.String,
		run: Schema.String,
		steps: Schema.Array(AutomationRunStep),
	}),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		const { automation, run, steps } = h.props
		return h.div.children(
			automationPathMap(h, steps),
			automationTrace(h, steps),
			...steps.flatMap((step, index) => {
				if (
					step.type !== "decide" ||
					step.probabilities === undefined ||
					steps.findLastIndex(({ node }) => node === step.node) !== index
				) {
					return []
				}
				const names = Object.keys(step.probabilities)
				const options = names.every((name) => /^\d+$/u.test(name)) ? ["pass", "fail"] : names
				return [
					AutomationDecisionFeedback(h, { props: { automation, run, node: step.node, options } }),
				]
			}),
		)
	},
})
