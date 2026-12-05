import type { AutomationAgentNode } from "@checkfu/sdk/Schemas"
import { Description, DescriptionList } from "@checkfu/ui/collection"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { WorkflowAgentIdentity } from "../workflow-overview.ts"

export type AgentStep = typeof AutomationAgentNode.Encoded

export const agentPaths = [
	["done", "On completion", "End workflow"],
	["needs_action", "When input is needed", "End workflow"],
	["error", "On error", "Fail run"],
	["not_met", "When criteria are unmet", "End workflow"],
] as const

export const endAgentPaths = { done: null, needs_action: null, error: null }

export const canHandOff = (node: AgentStep) =>
	node.criteria === undefined &&
	node.then !== undefined &&
	Object.values(node.then).every((target) => target === null)

export const workflowAgentChecks = <M>(h: Html.H<M>, criteria: AgentStep["criteria"]) =>
	criteria === undefined
		? null
		: h.section.attr("aria-label", "Output checks").children(
				h.h4.attrs(sx(ui.label)).children("Output checks"),
				DescriptionList(
					h,
					criteria.checks.flatMap(({ name, ask }) => Description(h, name, [ask])),
				),
			)

export const WorkflowAgentVersion = Html.component({
	name: "WorkflowAgentVersion",
	props: WorkflowAgentIdentity,
	model: Schema.Null,
	message: Schema.Never,
	queries: {
		agent: { query: GetAgent, args: ({ props }) => props, dropPrevious: true },
	},
	restore: false,
})
	.make({
		init: () => null,
		update: ($) => $.model,
		view: (h) => {
			const { id, version } = h.props
			const agent = valueOf(h.queries.agent)
			const label = agent?.id === id && agent.version === version ? agent.name : "Agent"
			return h.a
				.attrs({
					href: hrefWith(`/agents/${encodeURIComponent(id)}`, { version }),
					...sx(ui.link),
				})
				.children(`${label} v${version}`)
		},
	})
	.pipe(Component.provide([GetAgent.layer]))
