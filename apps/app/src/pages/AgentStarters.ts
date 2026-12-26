import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { Draft, ListModels, suggestedModels } from "../effect-ui/AgentData.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import { same, emptyDraft, modelArgs } from "../agent-draft.ts"
import { starterDefinitions } from "../generated/AgentStarters.ts"
import { starters, starterDraft } from "../agent-starters.ts"
import { agentStyles as styles } from "../agent-styles.ts"

const Event = UiSchema.TaggedEnum({ Picked: { draft: Draft } })
export const AgentStarters = Html.component({
	name: "AgentStarters",
	props: Schema.Struct({ draft: Draft, blocked: Schema.Boolean }),
	message: Event,
	events: Event,
	model: Schema.Null,
	restore: false,
	queries: {
		models: {
			query: ListModels,
			args: ({ props }) => modelArgs(props, ""),
		},
		agents: { query: ListWorkspaceItems, args: () => ({ kind: "agents" as const }) },
	},
})
	.make({
		init: () => null,
		update: { Picked: ($, event) => $.emit(event) },
		view: (h) => {
			const { draft, blocked } = h.props
			const agents = valueOf(h.queries.agents)?.items ?? []
			const [suggested = ""] = suggestedModels(
				valueOf(h.queries.models)?.items ?? [],
				agents.flatMap(({ archived, model }) => (archived ? [] : [model])),
			)
			const starterModel = draft.model.trim() || suggested
			const showStarters =
				same(draft, { ...emptyDraft, model: draft.model }) ||
				starters.some((item) => same(draft, starterDraft(item, draft.model)))

			return showStarters
				? h.div
						.key("starters")
						.attrs(sx(styles.fields))
						.children(
							h.h2
								.attrs({ tabindex: "-1", ...sx(styles.sectionTitle) })
								.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
								.children("Start from a preset"),
							h.div.attrs(sx(styles.row)).children(
								starters.map((item) =>
									Button(h, {
										variant: draft.name === item.name ? "default" : "outline",
										type: "button",
									})
										.key(item.name)
										.disabled(blocked || h.queries.models.waiting || h.queries.agents.waiting)
										.on(
											"click",
											Event.Picked({
												draft: starterDraft(item, starterModel),
											}),
										)
										.children(item.name),
								),
							),
							h.p
								.attrs(sx(ui.controlHint))
								.children(
									draft.name === starterDefinitions.coding.name
										? "File tools and bash. Mount your repository when you start a session."
										: draft.name === starterDefinitions.shell.name
											? "Bash only. Shell commands can read and change files."
											: draft.name === starterDefinitions.research.name
												? "Search and read web pages. Search requires unrestricted networking."
												: draft.name === starterDefinitions.plain.name
													? "Replies only. No tools."
													: "Choose a starting point or fill in the form below. You can edit all fields.",
								),
						)
				: h.div.attrs({ hidden: "" }).children()
		},
	})
	.pipe(Component.provide([ListModels.layer, ListWorkspaceItems.layer]))
