import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { WorkflowAgentIdentity, WorkflowOverview, WorkflowRevision } from "../workflow-overview.ts"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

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

const StateControls = Component.lazy("AutomationStateControls", () =>
	import("./AutomationStateControls.ts").then(
		({ AutomationStateControls }) => AutomationStateControls,
	),
)

const DraftPanel = Component.lazy("AutomationWorkflowDraft", () =>
	import("./AutomationWorkflowDraft.ts").then(
		({ AutomationWorkflowDraft }) => AutomationWorkflowDraft,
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
})

const EditTrigger = Html.ref("AutomationWorkflowPanel.editTrigger", "button")
const DraftTrigger = Html.ref("AutomationWorkflowPanel.draftTrigger", "button")

const Message = UiSchema.TaggedEnum({
	Edit: {},
	OpenDraft: {},
	CloseDraft: {},
	PublishedDraft: {},
	Closed: {},
	Saved: { selected: Schema.String, snapshot: Schema.optionalKey(WorkflowRevision) },
	ToggleMap: {},
	SelectNode: { node: Schema.String },
})

const Events = UiSchema.TaggedEnum({ Editing: { active: Schema.Boolean }, Saved: {} })

export const AutomationWorkflowPanel = Html.component({
	name: "AutomationWorkflowPanel",
	props: Schema.Struct({
		id: Schema.String,
		workflow: WorkflowOverview,
		revision: Schema.Finite,
		prompt: Schema.String,
		agent: Schema.NullOr(WorkflowAgentIdentity),
		environment: Schema.NullOr(Schema.String),
		archived: Schema.Boolean,
		startEditing: Schema.Boolean,
		startDraft: Schema.Boolean,
		runs: Schema.Array(Schema.Struct({ id: Schema.String, run: Schema.Finite })),
	}),
	model: Schema.Struct({
		editing: Schema.Boolean,
		draft: Schema.Boolean,
		map: Schema.Boolean,
		selected: Schema.String,
		saved: Schema.NullOr(WorkflowRevision),
	}),
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: ({ props }) => ({
		editing: props.startEditing,
		draft: props.startDraft,
		map: false,
		selected: props.workflow.start,
		saved: null,
	}),
	update: {
		Edit: ($) => $.evolve({ editing: true }).emit(Events.Editing({ active: true })),
		OpenDraft: ($) => $.evolve({ draft: true }),
		CloseDraft: ($) => $.evolve({ draft: false }).run(focusWhenLost(DraftTrigger)),
		PublishedDraft: ($) => $.emit(Events.Saved()),
		Closed: ($) =>
			$.evolve({ editing: false })
				.emit(Events.Editing({ active: false }))
				.run(focusWhenLost(EditTrigger)),
		Saved: ($, { selected, snapshot }) =>
			$.evolve({ editing: false, selected, saved: snapshot ?? $.model.saved })
				.emit(Events.Saved())
				.run(focusWhenLost(EditTrigger)),
		ToggleMap: ($) => $.evolve({ map: !$.model.map }),
		SelectNode: ($, { node }) => $.evolve({ selected: node }),
	},
	view: (h, model) => {
		const latest = h.props
		const { workflow, ...props } =
			model.saved !== null && model.saved.revision > latest.revision
				? { ...latest, ...model.saved }
				: latest
		const { definition, nodes, order } = workflow
		const selected = Object.hasOwn(definition.nodes, model.selected)
			? model.selected
			: workflow.start
		if (model.editing) {
			return Editor(h, {
				props: { ...props, definition, map: model.map, selected },
				onEmit: {
					Closed: () => Message.Closed(),
					Saved: ({ _tag, ...receipt }) => Message.Saved(receipt),
				},
				fallback: (result) => loadingPart(h, result, "workflow editor"),
			})
		}
		const showMap = order === null || model.map
		const headingId = "automation-workflow-heading"
		const button = (label: string, message: typeof Message.Type) =>
			Button(h, { size: "sm", variant: "outline" }).on("click", message).children(label)
		return h.section.attrs({ "aria-labelledby": headingId, ...sx(styles.stack) }).children(
			h.div
				.attrs(sx(styles.row))
				.children(
					h.h2.attrs({ id: headingId, ...sx(ui.label, ui.fill) }).children("Workflow"),
					order === null || workflow.agentOnly
						? null
						: button(showMap ? "Show list" : "Show map", Message.ToggleMap()),
					props.archived || model.draft
						? null
						: button("Edit workflow", Message.Edit()).ref(EditTrigger),
					props.archived || model.draft
						? null
						: button("Draft workflow", Message.OpenDraft()).ref(DraftTrigger),
				),
			model.draft
				? DraftPanel(h, {
						props: { id: props.id, runs: props.runs },
						onEmit: {
							Closed: () => Message.CloseDraft(),
							Published: () => Message.PublishedDraft(),
						},
						fallback: (result) => loadingPart(h, result, "draft controls"),
					})
				: showMap
					? PreviewMap(h, {
							props: { selected, definition, agent: props.agent },
							onEmit: { Selected: ({ node }) => Message.SelectNode({ node }) },
							fallback: (result) => loadingPart(h, result, "workflow map"),
						})
					: workflow.agentOnly
						? h.p.attrs(sx(ui.muted)).children("Each run starts the configured agent.")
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
			nodes.some(({ type }) => type === "code" || type === "each")
				? StateControls(h, { props: { id: props.id, archived: props.archived } })
				: null,
		)
	},
})
