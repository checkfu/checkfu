import { workspacesUpdate } from "@checkfu/sdk/fetch"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { PendingBlock } from "@checkfu/ui/pending-block"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, Router, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage } from "../api.ts"
import {
	AgentCredentials,
	ListModels,
	ModelRetirement,
	WorkspaceModelAlias,
	WorkspaceModelChoice,
	WorkspaceModels,
	workspaceModelChoices,
} from "../effect-ui/AgentData.ts"
import { draftDiscardDialog } from "../effect-ui/DraftDiscardDialog.ts"
import { FocusFragmentTarget, FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { blockDraftNavigation, RetryDiscardedNavigation } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { credentialLabels, isProviderCredentialId } from "../model-provider-credentials.ts"
import { getActiveWorkspaceId } from "../workspace-selection.ts"
import { credentialProblem, RetirementNote } from "./RetirementNote.ts"

const styles = stylex.create({
	panel: { maxWidth: "42rem", display: "flex", flexDirection: "column", rowGap: space.xl },
	title: { fontWeight: 600 },
	form: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		padding: space.xl,
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
	},
	actions: { display: "flex", alignItems: "center", gap: space.md },
})

// The button that was pressed is off while saving, so what came of it takes the focus nobody else has taken.
const focusOutcome = FocusOnMount({ enabled: true, onlyWhenUnfocused: true })

const labels: Record<typeof WorkspaceModelAlias.Type, string> = {
	"workspace-default": "Default model",
	"workspace-fast": "Fast model",
}

const Message = UiSchema.TaggedEnum({
	ChangedId: { value: Schema.String },
	ChangedCredential: { value: Schema.String },
	Submitted: {},
	Saved: { choice: WorkspaceModelChoice },
	SaveFailed: { message: Schema.String },
	ReviewedNavigation: { attempt: Router.Attempt },
	KeptEditing: {},
	Discarded: {},
	RetryBlocked: {},
	WorkspaceRead: {},
})

class SaveModel extends Command.Service<SaveModel>()("dashboard/SaveWorkspaceModel", {
	args: { alias: WorkspaceModelAlias, choice: WorkspaceModelChoice },
	success: Message,
	invalidates: () => [WorkspaceModels],
}) {
	static readonly layer = this.toLayer(({ alias, choice: { id, credential } }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const model =
					id === ""
						? null
						: {
								id,
								...(isProviderCredentialId(credential)
									? { provider_credential_id: credential }
									: {}),
							}
				const saved = await apiRequest(workspacesUpdate, {
					path: { workspace_id: getActiveWorkspaceId() },
					body:
						alias === "workspace-default"
							? { default_model: model }
							: { default_fast_model: model },
					signal,
				})
				return workspaceModelChoices(saved)[alias]
			},
			catch: errorMessage,
		}).pipe(
			Effect.match({
				onSuccess: (choice) => Message.Saved({ choice }),
				onFailure: (message) => Message.SaveFailed({ message }),
			}),
		),
	)
}

const isStored = (
	{ id, credential }: typeof WorkspaceModelChoice.Type,
	stored: typeof WorkspaceModelChoice.Type,
) => id.trim() === stored.id && credential === stored.credential

const DefaultModelForm = Html.component({
	name: "DefaultModelForm",
	props: Schema.Struct({ alias: WorkspaceModelAlias, current: WorkspaceModelChoice }),
	model: Schema.Struct({
		id: Schema.String,
		credential: Schema.String,
		saving: Schema.Boolean,
		saved: Schema.Boolean,
		/** The choice the workspace has, as last read or saved here. */
		stored: WorkspaceModelChoice,
		error: Schema.NullOr(Schema.String),
		navigation: Schema.NullOr(Router.Attempt),
		leaving: Schema.Boolean,
	}),
	message: Message,
	restore: false,
	queries: {
		models: {
			query: ListModels,
			args: ({ model }) => ({ search: model.id.trim() }),
			dropPrevious: true,
			debounce: "150 millis",
		},
		keys: { query: AgentCredentials, args: () => ({}) },
		workspace: {
			query: WorkspaceModels,
			args: () => ({}),
			onChange: (result) =>
				result.waiting || errorOf(result) !== undefined ? undefined : Message.WorkspaceRead(),
		},
		saved: {
			query: ModelRetirement,
			args: ({ model }) => {
				const { id } = model.stored
				return id === "" ? undefined : { id }
			},
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			...props.current,
			saving: false,
			saved: false,
			stored: props.current,
			error: null,
			navigation: null,
			leaving: false,
		}),
		subscriptions: ({ model, props: { alias } }) => [
			!model.leaving &&
				!isStored(model, model.stored) &&
				blockDraftNavigation(alias, (attempt) => Message.ReviewedNavigation({ attempt })),
		],
		update: {
			// A saved key belongs to one provider, so another model starts without one.
			ChangedId: ($, { value }) =>
				$.evolve({ id: value, credential: "", saved: false, error: null }),
			ChangedCredential: ($, { value }) =>
				$.evolve({ credential: value, saved: false, error: null }),
			Submitted: ($) => {
				const { id, credential, saving } = $.model
				return saving
					? $.model
					: $.evolve({ saving: true, saved: false, error: null }).run(
							SaveModel.make({ alias: $.props.alias, choice: { id: id.trim(), credential } }),
						)
			},
			Saved: ($, { choice }) =>
				$.evolve({
					...choice,
					saving: false,
					saved: true,
					stored: choice,
					navigation: null,
				}),
			SaveFailed: ($, { message }) => $.evolve({ saving: false, error: message }),
			ReviewedNavigation: ($, { attempt }) => $.evolve({ navigation: attempt }),
			KeptEditing: ($) => $.evolve({ navigation: null }),
			Discarded: ($) => {
				const { navigation, saving } = $.model
				return navigation === null || saving
					? $.model
					: $.evolve({ navigation: null, leaving: true }).run(
							RetryDiscardedNavigation.make({ attempt: navigation }).pipe(
								Command.map((outcome) =>
									outcome === "navigated" ? Component.noop : Message.RetryBlocked(),
								),
							),
						)
			},
			RetryBlocked: ($) => $.evolve({ leaving: false }),
			// A form nobody changed follows the workspace; typed text stays.
			WorkspaceRead: ($) => {
				const { stored, saved } = $.model
				const choice = valueOf($.queries.workspace)?.[$.props.alias]
				if (choice === undefined) {
					return $.model
				}
				return isStored($.model, stored)
					? $.evolve({ ...choice, stored: choice, saved: saved && isStored(choice, stored) })
					: $.evolve({ stored: choice })
			},
		},
		view: (h, { id, credential, saving, saved, stored, error, navigation }) => {
			const { alias } = h.props
			const keys = valueOf(h.queries.keys) ?? []
			const labelFor = credentialLabels(keys)
			const list = h.id("models")
			const unchanged = isStored({ id, credential }, stored)
			const problem = unchanged
				? credentialProblem(
						stored,
						valueOf(h.queries.keys),
						valueOf(h.queries.saved)?.unusable_reason,
					)
				: null
			// The deployment's own key, or a provider the workspace describes, may serve a model that no list names.
			const unlisted =
				unchanged &&
				credential === "" &&
				errorOf(h.queries.saved)?.unavailable === true &&
				valueOf(h.queries.keys)?.some(({ provider }) => stored.id.startsWith(`${provider}/`)) ===
					false
			return h.form
				.attrs({ "aria-label": labels[alias], ...sx(styles.form) })
				.on("submit", Message.Submitted())
				.children(
					navigation === null
						? null
						: draftDiscardDialog(h, {
								resource: "model",
								closing: false,
								pending: saving,
								keepEditing: Message.KeptEditing(),
								confirm: Message.Discarded(),
							}),
					Field(
						h,
						{
							id: `${alias}-model`,
							label: labels[alias],
							description: `New sessions of every agent whose model is ${alias} run on it. Leave it empty to set none.`,
						},
						(attrs) => [
							Input(h, { style: ui.code })
								.attrs({ ...attrs, list, autocomplete: "off", spellcheck: "false" })
								.disabled(saving)
								.value(id)
								.on("input", ({ value }) => Message.ChangedId({ value })),
							h.datalist
								.attr("id", list)
								.children(
									valueOf(h.queries.models)?.items.map((model) =>
										h.option.key(model.id).attr("value", model.id),
									),
								),
						],
					),
					id.trim() === "" || (keys.length === 0 && credential === "")
						? null
						: Field(h, { id: `${alias}-credential`, label: "Model credential" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.disabled(saving)
									.value(credential)
									.on("change", ({ value }) => Message.ChangedCredential({ value }))
									.children(
										h.option.attr("value", "").children("Automatic"),
										credential === "" || keys.some((key) => key.id === credential)
											? null
											: h.option.attr("value", credential).children("Unavailable credential"),
										keys.map((key) =>
											h.option.key(key.id).attr("value", key.id).children(labelFor(key)),
										),
									),
							]),
					problem === null ? null : Callout(h, "error", [problem]),
					unlisted
						? Callout(h, "info", [
								"This model is not in the model list. It may still run. Check its ID, and that its provider has a credential.",
							])
						: null,
					unchanged && id !== "" ? RetirementNote(h, { props: { id: stored.id } }) : null,
					error === null
						? null
						: h.div
								.attr("tabindex", "-1")
								.onMount(focusOutcome)
								.children(Callout(h, "error", [error])),
					h.div.attrs(sx(styles.actions)).children(
						Button(h, { type: "submit", size: "sm" })
							.disabled(saving || unchanged)
							.children(saving ? "Saving…" : "Save"),
						saved && unchanged && problem === null
							? h.span
									.attrs({ role: "status", tabindex: "-1", ...sx(ui.hint) })
									.onMount(focusOutcome)
									.children("Saved.")
							: null,
					),
				)
		},
	})
	.pipe(
		Component.provide([
			ListModels.layer,
			AgentCredentials.layer,
			ModelRetirement.layer,
			WorkspaceModels.layer,
			SaveModel.layer,
			RetryDiscardedNavigation.layer,
		]),
	)

export const WorkspaceDefaultModels = Html.component({
	name: "WorkspaceDefaultModels",
	props: Schema.Struct({}),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: { models: { query: WorkspaceModels, args: () => ({}) } },
})
	.make({
		init: () => null,
		update: {},
		view: (h) => {
			const models = valueOf(h.queries.models)
			return h.section
				.attrs({ "aria-labelledby": "workspace-default-models", ...sx(styles.panel) })
				.children(
					h.h2
						.attrs({
							id: "workspace-default-models",
							tabindex: "-1",
							...sx(ui.label, styles.title),
						})
						.onMount(FocusFragmentTarget({ anchor: "workspace-default-models" }))
						.children("Default models"),
					h.p
						.attrs(sx(ui.hint))
						.children(
							"Open sessions keep the model they started with, and agents that name a model of their own do not follow these. Only the deployment’s root API key can change them.",
						),
					models === undefined
						? errorOf(h.queries.models) === undefined
							? PendingBlock(h, "Loading default models", 2)
							: Callout(h, "error", ["Could not read the workspace. Reload the page."])
						: null,
					...(models === undefined
						? []
						: WorkspaceModelAlias.literals.map((alias) =>
								DefaultModelForm(h, { key: alias, props: { alias, current: models[alias] } }),
							)),
				)
		},
	})
	.pipe(Component.provide(WorkspaceModels.layer))
