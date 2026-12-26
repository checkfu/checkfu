import {
	automationsDiscardDraft,
	automationsPublishDraft,
	automationsRetrieve,
	automationsRetrieveDraft,
} from "@checkfu/sdk/fetch"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { agentSelector } from "../automation-form-draft.ts"
import { errorMessage } from "../api.ts"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"
import { WorkflowDraftEditorContext } from "../workflow-draft.ts"
import { workflowGraph } from "../workflow-overview.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { AutomationWorkflowEditor } from "./AutomationWorkflow.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.sm },
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm },
})

type Document = typeof WorkflowDraftEditorContext.Type.definition

const documentOf = (automation: JsonAutomation): Document => {
	const {
		name,
		description,
		agent,
		environment_id,
		initial_events,
		schedule,
		resources,
		vault_ids,
		mcp_server_credentials,
		machine_credentials,
		custom_tools,
		approvals,
		start,
		nodes,
		connections,
		run_budget_micro_usd,
		platform_triggers,
		polling,
	} = automation
	return {
		name,
		description,
		...(agent === null ? {} : { agent: agentSelector(agent) }),
		...(environment_id === null ? {} : { environment_id }),
		...(initial_events === null ? {} : { initial_events }),
		schedule,
		resources,
		vault_ids,
		mcp_server_credentials,
		machine_credentials,
		custom_tools,
		approvals,
		...(start === undefined || nodes === undefined ? {} : { start, nodes }),
		...(connections === undefined ? {} : { connections }),
		...(run_budget_micro_usd === undefined ? {} : { run_budget_micro_usd }),
		...(platform_triggers === undefined ? {} : { platform_triggers }),
		...(polling === undefined ? {} : { polling }),
	}
}

const LoadedDraft = Schema.Struct({
	context: WorkflowDraftEditorContext,
	live_revision: Schema.Finite,
	saved: Schema.Boolean,
	source_revision: Schema.optionalKey(Schema.Finite),
})
const PanelState = UiSchema.TaggedEnum({
	Loading: {},
	Viewing: { draft: LoadedDraft },
	Editing: { draft: LoadedDraft },
	ConfirmingDiscard: { draft: LoadedDraft },
	ReadFailed: { error: Schema.String },
})
const Message = UiSchema.TaggedEnum({
	ClosePanel: {},
	Refresh: {},
	Loaded: { draft: LoadedDraft },
	LoadFailed: { error: Schema.String },
	Edit: {},
	CloseEditor: {},
	Saved: {},
	ConfirmDiscard: {},
	CancelDiscard: {},
	Discard: {},
	Discarded: {},
	Publish: {},
	Published: { revision: Schema.Finite },
	WriteFailed: { error: Schema.String },
})
const Events = UiSchema.TaggedEnum({ Closed: {}, Published: {} })

class LoadDraft extends Command.Service<LoadDraft>()("dashboard/LoadAutomationDraft", {
	args: { id: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				const scope = await readAutomationScope(signal)
				const client = scopedAutomationClient(scope)
				const request = { path: { automation_id: id }, signal }
				const [automation, current] = await Promise.all([
					client(automationsRetrieve, request),
					client(automationsRetrieveDraft, request),
				])
				const draft = current.draft
				return Message.Loaded({
					draft: {
						context: {
							scope,
							revision: current.revision,
							base_revision: draft.status === "saved" ? draft.base_revision : automation.revision,
							definition: draft.status === "saved" ? draft.definition : documentOf(automation),
						},
						live_revision: automation.revision,
						saved: draft.status === "saved",
						...(draft.status === "saved" && draft.source_revision !== undefined
							? { source_revision: draft.source_revision }
							: {}),
					},
				})
			} catch (error) {
				return Message.LoadFailed({ error: errorMessage(error) })
			}
		}),
	)
}

class WriteDraft extends Command.Service<WriteDraft>()("dashboard/WriteAutomationDraft", {
	args: {
		id: Schema.String,
		scope: Schema.String,
		revision: Schema.Finite,
		publish: Schema.Boolean,
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, scope, revision, publish }) =>
		Effect.promise(async (signal) => {
			try {
				const client = scopedAutomationClient(scope)
				const request = { path: { automation_id: id }, body: { revision }, signal }
				if (publish) {
					const result = await client(automationsPublishDraft, request)
					return Message.Published({ revision: result.revision })
				}
				await client(automationsDiscardDraft, request)
				return Message.Discarded()
			} catch (error) {
				return Message.WriteFailed({ error: errorMessage(error) })
			}
		}),
	)
}

export const AutomationWorkflowDraft = Html.component({
	name: "AutomationWorkflowDraft",
	props: Schema.Struct({
		id: Schema.String,
		runs: Schema.Array(Schema.Struct({ id: Schema.String, run: Schema.Finite })),
	}),
	model: Schema.Struct({
		panel: PanelState,
		error: Schema.NullOr(Schema.String),
		published: Schema.NullOr(Schema.Finite),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: ($) =>
			$.set({ panel: PanelState.Loading(), error: null, published: null }).run(
				LoadDraft.make({ id: $.props.id }),
			),
		update: {
			ClosePanel: ($) => $.emit(Events.Closed()),
			Refresh: ($) =>
				$.evolve({ panel: PanelState.Loading(), error: null }).run(
					LoadDraft.make({ id: $.props.id }),
				),
			Loaded: ($, { draft }) => $.evolve({ panel: PanelState.Viewing({ draft }) }),
			LoadFailed: ($, { error }) => $.evolve({ panel: PanelState.ReadFailed({ error }) }),
			Edit: ($) =>
				$.model.panel._tag === "Viewing"
					? $.evolve({ panel: PanelState.Editing({ draft: $.model.panel.draft }), error: null })
					: $.model,
			CloseEditor: ($) =>
				$.model.panel._tag === "Editing"
					? $.evolve({ panel: PanelState.Viewing({ draft: $.model.panel.draft }) })
					: $.model,
			Saved: ($) =>
				$.evolve({ panel: PanelState.Loading(), error: null }).run(
					LoadDraft.make({ id: $.props.id }),
				),
			ConfirmDiscard: ($) =>
				$.model.panel._tag === "Viewing" && $.model.panel.draft.saved
					? $.evolve({ panel: PanelState.ConfirmingDiscard({ draft: $.model.panel.draft }) })
					: $.model,
			CancelDiscard: ($) =>
				$.model.panel._tag === "ConfirmingDiscard"
					? $.evolve({ panel: PanelState.Viewing({ draft: $.model.panel.draft }) })
					: $.model,
			Discard: ($) => {
				const panel = $.model.panel
				return panel._tag === "ConfirmingDiscard"
					? $.evolve({ error: null }).run(
							WriteDraft.make({
								id: $.props.id,
								scope: panel.draft.context.scope,
								revision: panel.draft.context.revision,
								publish: false,
							}),
						)
					: $.model
			},
			Discarded: ($) =>
				$.evolve({ panel: PanelState.Loading(), error: null }).run(
					LoadDraft.make({ id: $.props.id }),
				),
			Publish: ($) => {
				const panel = $.model.panel
				return panel._tag === "Viewing" &&
					panel.draft.saved &&
					panel.draft.live_revision === panel.draft.context.base_revision
					? $.evolve({ error: null }).run(
							WriteDraft.make({
								id: $.props.id,
								scope: panel.draft.context.scope,
								revision: panel.draft.context.revision,
								publish: true,
							}),
						)
					: $.model
			},
			Published: ($, { revision }) =>
				$.evolve({ panel: PanelState.Loading(), published: revision, error: null })
					.emit(Events.Published())
					.run(LoadDraft.make({ id: $.props.id })),
			WriteFailed: ($, { error }) => $.evolve({ error }),
		},
		view: (h, model) => {
			const panel = model.panel
			const button = (label: string, message: typeof Message.Type, disabled = false) =>
				Button(h, { size: "sm", variant: "outline" })
					.disabled(disabled || h.isRunning(WriteDraft))
					.on("click", message)
					.children(label)
			if (panel._tag === "Loading") {
				return h.p.attr("role", "status").children("Loading draft…")
			}
			if (panel._tag === "ReadFailed") {
				return h.div.children(
					Callout(h, "error", [panel.error]),
					button("Retry draft", Message.Refresh()),
					button("Close draft panel", Message.ClosePanel()),
				)
			}
			const { context, live_revision, saved, source_revision } = panel.draft
			const stale = context.base_revision !== live_revision
			if (panel._tag === "Editing") {
				const { definition } = context
				const graph = workflowGraph(definition)
				return AutomationWorkflowEditor(h, {
					props: {
						id: h.props.id,
						definition: graph,
						revision: context.base_revision,
						prompt:
							definition.initial_events
								?.flatMap(({ content }) => content.map(({ text }) => text))
								.join("\n") ?? "",
						agent:
							typeof definition.agent === "object" && definition.agent.version !== undefined
								? { id: definition.agent.id, version: definition.agent.version }
								: null,
						environment: definition.environment_id ?? null,
						archived: stale,
						map: true,
						selected: graph.start,
						runs: h.props.runs,
						draft: context,
					},
					onEmit: {
						Closed: () => Message.CloseEditor(),
						Saved: () => Message.Saved(),
					},
				})
			}
			return h.div
				.attrs({
					role: "group",
					tabindex: "-1",
					"aria-label": "Workflow draft",
					...sx(styles.stack),
				})
				.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
				.children(
					model.published === null
						? null
						: h.p.attr("role", "status").children(`Published version ${model.published}.`),
					model.error === null ? null : Callout(h, "error", [model.error]),
					saved
						? h.p.children(
								source_revision === undefined
									? `Draft based on version ${context.base_revision}.`
									: `Restored from version ${source_revision}. Based on version ${context.base_revision}.`,
							)
						: h.p.children("No saved draft."),
					stale
						? h.p.children(
								`The current published version is ${live_revision}. Discard this draft to start again from that version.`,
							)
						: null,
					panel._tag === "ConfirmingDiscard"
						? h.div.children(
								h.p.children("Discard the saved draft?"),
								button("Discard draft", Message.Discard()),
								button("Keep draft", Message.CancelDiscard()),
							)
						: h.div.children(
								button(saved ? "Open draft" : "Create draft", Message.Edit()),
								saved ? button("Publish draft", Message.Publish(), stale) : null,
								saved ? button("Discard draft", Message.ConfirmDiscard()) : null,
								button("Refresh draft", Message.Refresh()),
								button("Close draft panel", Message.ClosePanel()),
							),
				)
		},
	})
	.pipe(Component.provide([LoadDraft.layer, WriteDraft.layer]))
