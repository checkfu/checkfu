import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { WorkflowOverview } from "../workflow-overview.ts"

const Editor = Component.lazy("AutomationWorkflowEditor", () =>
	import("./AutomationWorkflow.ts").then(
		({ AutomationWorkflowEditor }) => AutomationWorkflowEditor,
	),
)

const PreviewMap = Component.lazy("AutomationWorkflowPreviewMap", () =>
	import("./AutomationWorkflowMap.ts").then(
		({ AutomationWorkflowPreviewMap }) => AutomationWorkflowPreviewMap,
	),
)

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	node: {
		display: "flex",
		flexDirection: "column",
		gap: space.sm,
		borderInlineStartWidth: 2,
		borderInlineStartStyle: "solid",
		borderInlineStartColor: color.border,
		paddingInlineStart: space.lg,
	},
	detail: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
})

const Message = UiSchema.TaggedEnum({
	Edit: {},
	Closed: {},
	ToggleMap: {},
	SelectNode: { node: Schema.String },
})

export const AutomationWorkflowPanel = Html.component({
	name: "AutomationWorkflowPanel",
	props: Schema.Struct({
		id: Schema.String,
		workflow: WorkflowOverview,
		revision: Schema.Finite,
		prompt: Schema.String,
		archived: Schema.Boolean,
		runs: Schema.Array(Schema.Struct({ id: Schema.String, run: Schema.Finite })),
	}),
	model: Schema.Struct({
		editing: Schema.Boolean,
		map: Schema.Boolean,
		selected: Schema.String,
	}),
	message: Message,
	restore: false,
}).make({
	init: ({ props }) => ({ editing: false, map: false, selected: props.workflow.start }),
	update: {
		Edit: ($) => $.evolve({ editing: true }),
		Closed: ($) => $.evolve({ editing: false }),
		ToggleMap: ($) => $.evolve({ map: !$.model.map }),
		SelectNode: ($, { node }) => $.evolve({ selected: node }),
	},
	view: (h, model) => {
		const { workflow, ...props } = h.props
		const { definition, nodes, order } = workflow
		const selected = Object.hasOwn(definition.nodes, model.selected)
			? model.selected
			: workflow.start
		if (model.editing) {
			return Editor(h, {
				props: { ...props, definition, map: model.map, selected },
				onEmit: { Closed: () => Message.Closed() },
				fallback: () => h.p.attr("role", "status").children("Loading workflow editor…"),
			})
		}
		const showMap = order === null || model.map
		const selectedNode = definition.nodes[selected]
		const button = (label: string, message: typeof Message.Type) =>
			Button(h, { size: "sm", variant: "outline" }).on("click", message).children(label)
		return h.section.attrs({ "aria-label": "Before the agent runs", ...sx(styles.stack) }).children(
			h.div
				.attrs(sx(styles.row))
				.children(
					h.h2.attrs(sx(ui.label, ui.fill)).children("Before the agent runs"),
					order === null || workflow.agentOnly
						? null
						: button(showMap ? "Show list" : "Show map", Message.ToggleMap()),
					props.archived ? null : button("Edit workflow", Message.Edit()),
				),
			showMap
				? [
						PreviewMap(h, {
							props: { nodes, selected },
							onEmit: { Selected: ({ node }) => Message.SelectNode({ node }) },
							fallback: () => h.p.attr("role", "status").children("Loading workflow map…"),
						}),
						selectedNode === undefined
							? null
							: h.section
									.attrs({ "aria-label": "Selected workflow node", ...sx(styles.node) })
									.children(
										h.strong.children(selected),
										h.pre.attrs(sx(styles.detail)).children(JSON.stringify(selectedNode, null, 2)),
									),
					]
				: workflow.agentOnly
					? h.p.attrs(sx(ui.muted)).children("Every firing starts the configured agent.")
					: h.ol.attrs(sx(styles.stack)).children(
							order.map((id) => {
								const node = nodes.find((entry) => entry.id === id)
								return node === undefined
									? null
									: h.li
											.key(id)
											.attrs(sx(styles.node))
											.children(
												h.strong.children(node.type === "agent" ? "Start agent" : id),
												node.question === undefined ? null : h.p.children(node.question),
											)
							}),
						),
		)
	},
})
