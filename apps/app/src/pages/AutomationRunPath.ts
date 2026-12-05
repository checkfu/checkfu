import { AutomationRunStep } from "@checkfu/sdk/AutomationRuns"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { AutomationDecisionFeedback } from "./AutomationDecisionFeedback.ts"
import { AutomationRunFiles } from "./AutomationRunFiles.ts"
import { automationPathMap } from "./AutomationWorkflowMap.ts"
import { automationTrace } from "./AutomationWorkflowTrace.ts"

const pathProps = {
	automation: Schema.String,
	run: Schema.String,
	steps: Schema.Array(AutomationRunStep),
}
const styles = stylex.create({ stack: { display: "grid", gap: space.lg } })

export const AutomationRunPath = Html.component({
	name: "AutomationRunPath",
	props: Schema.Struct(pathProps),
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

export const AutomationRunPathDetails = Html.component({
	name: "AutomationRunPathDetails",
	props: Schema.Struct({ ...pathProps, sessionId: Schema.NullOr(Schema.String) }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		const { sessionId, ...path } = h.props
		const stepSessions = new Map<string, string>()
		for (const step of path.steps) {
			if (step.session_id !== undefined && step.session_id !== sessionId) {
				const label = step.visit === undefined ? step.node : `${step.node} · visit ${step.visit}`
				stepSessions.set(step.session_id, label)
			}
		}
		return h.div
			.attrs(sx(styles.stack))
			.children(
				h.section
					.attr("aria-label", "Workflow path")
					.children(AutomationRunPath(h, { props: path })),
				...Array.from(stepSessions, ([sessionId, step]) =>
					AutomationRunFiles(h, { key: sessionId, props: { sessionId, step } }),
				),
			)
	},
})
