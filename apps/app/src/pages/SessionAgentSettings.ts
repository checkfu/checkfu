import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { Button, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { ListModels, RefreshModels } from "../effect-ui/AgentData.ts"
import { ReasoningEffort } from "../effect-ui/AgentReads.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { agentEffortLabels } from "../harness-labels.ts"
import { SessionOverrideChange, SessionOverrideDraft } from "../session-agent-settings.ts"

const styles = stylex.create({ fields: { display: "grid", gap: space.lg, minWidth: 0 } })
const Events = UiSchema.TaggedEnum({ Changed: SessionOverrideChange })
const Message = UiSchema.TaggedEnum({ Changed: SessionOverrideChange, Retry: {}, More: {} })
const instructionsMode = Schema.is(SessionOverrideDraft.fields.instructionsMode)
const SessionAgentSettingsProps = Schema.Struct({
	harness: Schema.String,
	defaultModel: Schema.String,
	draft: SessionOverrideDraft,
	usesSavedCredential: Schema.Boolean,
	instructionsError: Schema.NullOr(Schema.String),
})

export const SessionAgentSettings = Html.component({
	name: "SessionAgentSettings",
	props: SessionAgentSettingsProps,
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		models: {
			query: ListModels,
			args: ({ props: { harness, draft } }) =>
				isAgentHarness(harness) ? { harness, search: draft.model.trim() } : undefined,
			dropPrevious: true,
			debounce: "150 millis",
		},
	},
})
	.make({
		init: () => null,
		update: {
			Changed: ($, change) => $.emit(change),
			More: ($) => $.loadMore("models"),
			Retry: ($) => {
				const { harness, draft } = $.props
				return valueOf($.queries.models)?.more._tag === "Failed"
					? $.loadMore("models")
					: isAgentHarness(harness)
						? $.run(RefreshModels.make({ harness, search: draft.model.trim() }))
						: $.model
			},
		},
		view: (h) => {
			const { harness, defaultModel, draft, usesSavedCredential, instructionsError } = h.props
			const models = valueOf(h.queries.models)
			const list = h.id("model-suggestions")
			return h.div.attrs(sx(styles.fields)).children(
				h.p.attrs(sx(ui.hint)).children("These settings apply only to this session."),
				Field(
					h,
					{
						id: "session-override-model",
						label: "Model override",
						description: usesSavedCredential
							? "Choose a model compatible with the Agent’s saved credential."
							: "Leave blank to use the Agent’s model.",
					},
					(attrs) => [
						Input(h, { style: ui.code })
							.attrs({ ...attrs, list, autocomplete: "off", placeholder: defaultModel })
							.disabled(!isAgentHarness(harness))
							.value(draft.model)
							.on("input", ({ value }) => Message.Changed({ changes: { model: value } })),
						h.datalist
							.attr("id", list)
							.children(models?.items.map(({ id }) => h.option.key(id).attr("value", id))),
						errorOf(h.queries.models) !== undefined || models?.more._tag === "Failed"
							? Button(h, { type: "button", variant: "outline", size: "sm" })
									.on("click", Message.Retry())
									.children("Retry model suggestions")
							: models === undefined || models.more._tag === "End"
								? null
								: Button(h, { type: "button", variant: "ghost", size: "sm" })
										.disabled(models.more._tag === "Loading")
										.on("click", Message.More())
										.children("Load more models"),
					],
				),
				isAgentHarness(harness)
					? Field(h, { id: "session-override-effort", label: "Reasoning effort" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value(draft.effort ?? "")
								.on("change", ({ value }) => {
									const effort = ReasoningEffort.literals.find((level) => level === value)
									return effort === undefined && value !== ""
										? undefined
										: Message.Changed({ changes: { effort: effort ?? null } })
								})
								.children(
									h.option.attr("value", "").children("Use Agent setting"),
									ReasoningEffort.literals.map((effort) =>
										h.option.key(effort).attr("value", effort).children(agentEffortLabels[effort]),
									),
								),
						])
					: null,
				Field(h, { id: "session-override-instructions-mode", label: "Instructions" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(draft.instructionsMode)
						.on("change", ({ value }) =>
							instructionsMode(value)
								? Message.Changed({ changes: { instructionsMode: value } })
								: undefined,
						)
						.children(
							h.option.attr("value", "inherit").children("Use Agent instructions"),
							h.option.attr("value", "replace").children("Write instructions"),
							h.option.attr("value", "omit").children("No instructions"),
						),
				]),
				draft.instructionsMode === "replace"
					? Field(
							h,
							{
								id: "session-override-instructions",
								label: "Session instructions",
								...(instructionsError === null ? {} : { error: instructionsError }),
							},
							(attrs) => [
								Textarea(h, { invalid: instructionsError !== null })
									.attrs({ ...attrs, rows: "4" })
									.value(draft.instructions)
									.on("input", ({ value }) =>
										Message.Changed({ changes: { instructions: value } }),
									),
							],
						)
					: null,
			)
		},
	})
	.pipe(Component.provide([ListModels.layer, RefreshModels.layer]))
