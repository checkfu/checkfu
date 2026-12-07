import { agentWrites, environmentWrites } from "../resource-writes-api.ts"
import { AGENT_HARNESSES, DEFAULT_AGENT_HARNESS, isAgentHarness } from "@checkfu/sdk/AgentInput"
import { AgentHarness, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import {
	AgentCredentials,
	ListModels,
	RefreshModelKeys,
	RefreshModels,
} from "../effect-ui/AgentData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { harnessLabels } from "../harness-labels.ts"
import { FocusSetupHeading } from "./SessionWorkspaceSetup.ts"
import { SetupChoice, SetupDraft } from "./session-setup-choice.ts"
import { ModelCredentialField } from "./ModelCredentialField.ts"
import { addProviderKey, focusProviderKey, providerKeySetup } from "./ProviderKeySetup.ts"
import type { Agent } from "../effect-ui/AgentReads.ts"

const styles = stylex.create({
	form: {
		maxWidth: "42rem",
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		padding: space.xl,
	},
	fields: { minWidth: 0, display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", gap: space.md },
	modelResults: {
		display: "grid",
		maxBlockSize: "12rem",
		overflowY: "auto",
		listStyle: "none",
		margin: 0,
		padding: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.md,
	},
	starterModels: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.sm,
		listStyle: "none",
		margin: 0,
		padding: 0,
	},
	modelOption: {
		width: "100%",
		height: "auto",
		minHeight: "2.75rem",
		justifyContent: "start",
		textAlign: "start",
		whiteSpace: "normal",
		overflowWrap: "anywhere",
	},
})

const Kind = Schema.Literals(["agent", "environment"])
const STARTER_MODEL_COUNT = 3
const ModelCredential = Schema.NullOr(ProviderCredentialId)
const Name = Html.ref("SessionResourceSetup.name", "input")
const ModelId = Html.ref("SessionResourceSetup.model", "input")
const CreateTrigger = Html.ref("SessionResourceSetup.create", "button")
const SignIn = Component.lazy("SessionSetupSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const Submission = Schema.Struct({
	body: Schema.String,
	key: Schema.String,
	outcomeUnknown: Schema.Boolean,
})
const proposedName = (kind: Kind) => (kind === "agent" ? "Assistant" : "Workspace")
const SetupDraftChange = { kind: Kind, state: SetupDraft }
const Message = UiSchema.TaggedEnum({
	ChangedName: { name: Schema.String },
	ChangedHarness: { harness: AgentHarness },
	ChangedModel: { model: Schema.String },
	ChangedCredential: { credential: ModelCredential },
	ChangedInstructions: { instructions: Schema.String },
	FindModels: {},
	SelectedModel: { model: Schema.String },
	MoreModels: {},
	RetryModels: {},
	RefreshModelKeys: {},
	AddCredential: {},
	CredentialAdded: { id: ProviderCredentialId },
	CredentialCanceled: {},
	Create: {},
	Cancel: {},
	Saved: { choice: SetupChoice },
	Failed: { error: Schema.String, refused: Schema.Boolean, signedOut: Schema.Boolean },
	Authenticated: {},
})
const Events = UiSchema.TaggedEnum({
	Started: { kind: Kind },
	Refused: { kind: Kind },
	Selected: { kind: Kind, choice: SetupChoice },
	Cancelled: { kind: Kind },
	DraftChanged: SetupDraftChange,
})

const setupChoiceOf = (row: typeof SetupChoice.Type | typeof Agent.Type): typeof SetupChoice.Type =>
	"type" in row && row.type === "agent"
		? { id: row.id, name: row.name, version: row.version, agent: row }
		: row

const refused = (error: unknown) =>
	error instanceof ApiError && [400, 403, 404, 422].includes(error.status)
class CreateChoice extends Command.Service<CreateChoice>()("dashboard/SessionCreateChoice", {
	args: {
		kind: Kind,
		name: Schema.String,
		harness: AgentHarness,
		model: Schema.String,
		credential: ModelCredential,
		instructions: Schema.NullOr(Schema.String),
		key: Schema.String,
	},
	success: Message,
	invalidates: ({ kind }) => [
		ListWorkspaceItems.entry({ kind: kind === "agent" ? "agents" : "environments" }),
	],
}) {
	static readonly layer = this.toLayer(
		({ kind, name, harness, model, credential, instructions, key }) =>
			Effect.promise(async () => {
				try {
					const choice =
						kind === "agent"
							? await agentWrites.create(
									{
										name,
										harness,
										model: {
											id: model,
											...(credential === null ? {} : { provider_credential_id: credential }),
										},
										...(instructions === null ? {} : { system: instructions }),
									},
									key,
								)
							: await environmentWrites.create({ name }, key)
					return Message.Saved({ choice: setupChoiceOf(choice) })
				} catch (error) {
					return Message.Failed({
						error: errorMessage(error),
						refused: refused(error),
						signedOut: isSignedOut(error),
					})
				}
			}),
	)
}

const SetupModel = Schema.Struct({
	name: Schema.String,
	harness: AgentHarness,
	model: Schema.String,
	credential: ModelCredential,
	instructions: Schema.String,
	finding: Schema.Boolean,
	modelSearch: Schema.String,
	pending: Schema.Boolean,
	submission: Schema.NullOr(Submission),
	error: Schema.NullOr(Schema.String),
	signInRequired: Schema.Boolean,
	addingCredential: Schema.Boolean,
})

type SetupModel = typeof SetupModel.Type
type Kind = typeof Kind.Type
const showStarterModels = (
	{ kind, optional }: { readonly kind: Kind; readonly optional: boolean },
	{ finding, model }: Pick<SetupModel, "finding" | "model">,
) => kind === "agent" && !optional && !finding && model.trim() === ""

const draftState = (kind: Kind, model: SetupModel): typeof SetupDraft.Type => {
	if (model.pending) {
		return "saving"
	}
	return model.name !== proposedName(kind) ||
		model.harness !== DEFAULT_AGENT_HARNESS ||
		model.model !== "" ||
		model.credential !== null ||
		model.instructions !== "" ||
		model.addingCredential ||
		model.submission?.outcomeUnknown === true
		? "edited"
		: "clean"
}

const reportDraft = <R, L>(
	context: { readonly props: { readonly kind: Kind }; readonly model: SetupModel },
	step: Component.Step<SetupModel, typeof Message.Type, typeof Events.Type, R, L>,
) => {
	const { kind } = context.props
	const next = draftState(kind, step.model)
	return next === draftState(kind, context.model)
		? step
		: step.emit(Events.DraftChanged({ kind, state: next }))
}

export const SessionResourceSetup = Html.component({
	name: "SessionResourceSetup",
	props: Schema.Struct({
		kind: Kind,
		optional: Schema.Boolean,
		focusNext: Schema.optionalKey(Schema.Boolean),
	}),
	model: SetupModel,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		keys: {
			query: AgentCredentials,
			args: ({ props }) => (props.kind === "agent" ? {} : undefined),
		},
		models: {
			query: ListModels,
			args: ({ model, props }) =>
				(props.kind === "agent" && model.finding) || showStarterModels(props, model)
					? { search: model.finding ? model.modelSearch : "", harness: model.harness }
					: undefined,
			dropPrevious: true,
			debounce: "150 millis",
		},
	},
})
	.make({
		init: ($) => {
			const initial = {
				name: proposedName($.props.kind),
				harness: DEFAULT_AGENT_HARNESS,
				model: "",
				credential: null,
				instructions: "",
				finding: false,
				modelSearch: "",
				pending: false,
				submission: null,
				error: null,
				signInRequired: false,
				addingCredential: false,
			}
			return $.props.optional
				? $.set(initial).run(HtmlCommand.focus(Name, () => Component.noop))
				: initial
		},
		update: {
			ChangedName: ($, { name }) => reportDraft($, $.evolve({ name })),
			ChangedHarness: ($, { harness }) =>
				harness === $.model.harness
					? $.model
					: reportDraft($, $.evolve({ harness, model: "", modelSearch: "", credential: null })),
			ChangedModel: ($, { model }) =>
				reportDraft($, $.evolve({ model, modelSearch: model.trim() })),
			ChangedCredential: ($, { credential }) => reportDraft($, $.evolve({ credential })),
			ChangedInstructions: ($, { instructions }) => reportDraft($, $.evolve({ instructions })),
			FindModels: ($) =>
				$.model.finding
					? $.evolve({ finding: false })
					: $.evolve({ finding: true, modelSearch: "" }).run(
							HtmlCommand.focus(ModelId, () => Component.noop),
						),
			SelectedModel: ($, { model }) =>
				reportDraft($, $.evolve({ model, finding: false })).run(
					HtmlCommand.focus(ModelId, () => Component.noop),
				),
			MoreModels: ($) => $.loadMore("models"),
			RetryModels: ($) =>
				valueOf($.queries.models)?.more._tag === "Failed"
					? $.loadMore("models")
					: $.run(RefreshModels.make({ search: $.model.modelSearch, harness: $.model.harness })),
			RefreshModelKeys: ($) => $.run(RefreshModelKeys.make()),
			AddCredential: ($) => reportDraft($, $.evolve({ addingCredential: true })),
			CredentialAdded: ($, { id }) =>
				reportDraft($, $.evolve({ addingCredential: false, credential: id })).run(
					RefreshModelKeys.make(),
					focusProviderKey(),
				),
			CredentialCanceled: ($) =>
				reportDraft($, $.evolve({ addingCredential: false })).run(focusProviderKey()),
			Cancel: ($) => {
				const { pending, submission } = $.model
				return pending || submission?.outcomeUnknown === true
					? $.model
					: $.emit(Events.Cancelled({ kind: $.props.kind }))
			},
			Create: ($) => {
				const { kind } = $.props
				const { harness, credential, pending, submission } = $.model
				const name = $.model.name.trim()
				const model = $.model.model.trim()
				if (pending || name === "" || (kind === "agent" && model === "")) {
					return $.model
				}
				const instructions = $.model.instructions.trim() === "" ? null : $.model.instructions
				const body = JSON.stringify({ name, harness, model, credential, instructions })
				const attempt =
					submission?.body === body
						? submission
						: { body, key: newIdempotencyKey(), outcomeUnknown: false }
				return reportDraft($, $.evolve({ pending: true, submission: attempt, error: null }))
					.emit(Events.Started({ kind }))
					.run(
						CreateChoice.make({
							kind,
							name,
							harness,
							model,
							credential,
							instructions,
							key: attempt.key,
						}),
					)
			},
			Saved: ($, { choice }) =>
				$.evolve({ pending: false, submission: null }).emit(
					Events.Selected({ kind: $.props.kind, choice }),
				),
			Failed: ($, { error, refused, signedOut }) => {
				if (signedOut) {
					return reportDraft($, $.evolve({ pending: false, signInRequired: true }))
				}
				const previous = $.model.submission
				// A refused retry cannot establish whether the earlier create committed.
				const confirmedRefusal = refused && previous?.outcomeUnknown !== true
				const submission =
					previous === null || confirmedRefusal ? null : { ...previous, outcomeUnknown: true }
				const next = reportDraft($, $.evolve({ pending: false, error, submission }))
				return confirmedRefusal ? next.emit(Events.Refused({ kind: $.props.kind })) : next
			},
			Authenticated: ($) =>
				$.evolve({ signInRequired: false }).run(
					HtmlCommand.focus(CreateTrigger, () => Component.noop),
				),
		},
		view: (
			h,
			{
				name,
				harness,
				model,
				credential,
				instructions,
				finding,
				modelSearch,
				pending,
				submission,
				error,
				signInRequired,
				addingCredential,
			},
		) => {
			const { kind, optional, focusNext } = h.props
			if (signInRequired) {
				return SignIn(h, {
					props: {
						embedded: true,
						idPrefix: `session-setup-${kind}-sign-in`,
						description: "Your draft is still here. Sign in again to continue setup.",
					},
					onEmit: { Authenticated: () => Message.Authenticated() },
					fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
				})
			}
			if (addingCredential) {
				return providerKeySetup(h, (id) =>
					id === null ? Message.CredentialCanceled() : Message.CredentialAdded({ id }),
				)
			}
			const agent = kind === "agent"
			const blocked = pending
			const unresolved = submission?.outcomeUnknown === true && !blocked
			const suggestions = valueOf(h.queries.models)
			const modelsFailed = errorOf(h.queries.models) !== undefined
			const starter = showStarterModels(h.props, { finding, model })
			const emptyModels =
				!starter && modelSearch !== ""
					? "No matching models."
					: harness === "custom"
						? "No managed models to suggest. Enter a model ID from your harness."
						: "No models to suggest. Add a provider key or choose another harness."
			const retryModels = Button(h, { variant: "outline", size: "sm" })
				.on("click", Message.RetryModels())
				.children("Retry model suggestions")
			const modelResults =
				!finding && !starter
					? null
					: modelsFailed
						? Callout(h, "error", ["Could not load model suggestions. ", retryModels])
						: suggestions === undefined
							? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading models…")
							: suggestions.items.length === 0
								? h.p.attrs({ role: "status", ...sx(ui.hint) }).children(emptyModels)
								: [
										h.ul
											.attrs({
												"aria-label": starter ? "Suggested models" : "Model suggestions",
												...sx(starter ? styles.starterModels : styles.modelResults),
											})
											.children(
												(starter
													? suggestions.items.slice(0, STARTER_MODEL_COUNT)
													: suggestions.items
												).map(({ id }) =>
													h.li.key(id).children(
														Button(h, {
															variant: starter ? "outline" : "ghost",
															size: "sm",
															style: styles.modelOption,
														})
															.on("click", Message.SelectedModel({ model: id }))
															.children(id),
													),
												),
											),
										starter || suggestions.more._tag === "End"
											? null
											: suggestions.more._tag === "Failed"
												? retryModels
												: Button(h, { variant: "ghost", size: "sm" })
														.disabled(suggestions.more._tag === "Loading")
														.on("click", Message.MoreModels())
														.children("Load more models"),
									]
			return h.form
				.attrs({ "aria-busy": pending ? "true" : undefined, ...sx(styles.form) })
				.on("submit", Message.Create())
				.children(
					h.h2
						.key(focusNext === true ? "next-step" : "heading")
						.attrs({ tabindex: focusNext === true ? "-1" : undefined, ...sx(ui.label) })
						.onMount(FocusSetupHeading({ enabled: focusNext === true }))
						.children(optional ? `New ${kind}` : `Create your first ${kind}`),
					h.fieldset
						.attrs(sx(styles.fields))
						.disabled(blocked || unresolved)
						.children(
							Field(
								h,
								{
									id: `session-setup-${h.props.kind}`,
									label: agent ? "Agent name" : "Environment name",
								},
								(attrs) => [
									Input(h)
										.ref(Name)
										.attrs({ ...attrs, required: "" })
										.value(name)
										.on("input", ({ value }) => Message.ChangedName({ name: value })),
								],
							),
							agent
								? Field(h, { id: "session-setup-harness", label: "Harness" }, (attrs) => [
										Select(h)
											.attrs(attrs)
											.value(harness)
											.on("change", ({ value }) =>
												isAgentHarness(value)
													? Message.ChangedHarness({ harness: value })
													: undefined,
											)
											.children(
												AGENT_HARNESSES.map((option) =>
													h.option
														.key(option)
														.attr("value", option)
														.children(harnessLabels[option]),
												),
											),
									])
								: null,
							agent
								? Field(
										h,
										{
											id: "session-setup-model",
											label: "Model",
											description:
												harness === "custom"
													? "Enter a model ID from your harness or browse Checkfu-managed models."
													: "Enter a model ID or browse the models for this harness.",
										},
										(attrs) => [
											Input(h, { style: ui.code })
												.ref(ModelId)
												.attrs({ ...attrs, required: "", autocomplete: "off" })
												.value(model)
												.on("input", ({ value }) => Message.ChangedModel({ model: value })),
											h.div.children(
												Button(h, { variant: "outline", size: "sm" })
													.attrs({
														"aria-expanded": finding ? "true" : "false",
														"aria-controls": "session-setup-models",
													})
													.on("click", Message.FindModels())
													.children(finding ? "Close model catalog" : "Browse models"),
											),
										],
									)
								: null,
							agent
								? [
										starter
											? h.div
													.key("starter-models")
													.attrs(sx(styles.fields))
													.children(
														h.p.attrs(sx(ui.controlHint)).children("Suggested models"),
														modelResults,
													)
											: null,
										h.div
											.key("model-catalog")
											.attrs({ id: "session-setup-models", hidden: finding ? undefined : "" })
											.children(finding ? modelResults : null),
									]
								: null,
							agent
								? ModelCredentialField(h, {
										id: "session-setup-model-credential",
										selected: credential ?? "",
										keys: valueOf(h.queries.keys) ?? [],
										waiting: h.queries.keys.waiting,
										description:
											errorOf(h.queries.keys) === undefined
												? "Choose a saved key for the model’s provider."
												: "Provider credentials could not be loaded.",
										change: (credential) => Message.ChangedCredential({ credential }),
										refresh: Message.RefreshModelKeys(),
										keyAction: addProviderKey(h, Message.AddCredential()),
									})
								: null,
							agent
								? Field(
										h,
										{
											id: "session-setup-instructions",
											label: "Agent instructions (optional)",
											description: "These instructions apply to every session with this agent.",
										},
										(attrs) => [
											Textarea(h)
												.attrs({ ...attrs, rows: "3" })
												.value(instructions)
												.on("input", ({ value }) =>
													Message.ChangedInstructions({ instructions: value }),
												),
										],
									)
								: null,
						),
					error === null ? null : Callout(h, "error", [error]),
					unresolved
						? h.p.attrs(sx(ui.hint)).children("Retry creation to confirm whether it was saved.")
						: null,
					h.div.attrs(sx(styles.row)).children(
						Button(h, { type: "submit" })
							.ref(CreateTrigger)
							.disabled(blocked || name.trim() === "" || (agent && model.trim() === ""))
							.children(
								pending
									? `Creating ${kind}…`
									: unresolved
										? `Retry creating ${kind}`
										: `Create ${kind}`,
							),
						optional
							? Button(h, { type: "button", variant: "outline" })
									.disabled(blocked || unresolved)
									.on("click", Message.Cancel())
									.children("Cancel")
							: null,
					),
				)
		},
	})
	.pipe(
		Component.provide([
			CreateChoice.layer,
			AgentCredentials.layer,
			ListModels.layer,
			RefreshModelKeys.layer,
			RefreshModels.layer,
		]),
	)
