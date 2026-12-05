import { agentWrites, environmentWrites } from "../resource-writes-api.ts"
import { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import {
	ApiError,
	checkfu,
	errorMessage,
	isAcceptedReceipt,
	isSignedOut,
	newIdempotencyKey,
} from "../api.ts"
import {
	AgentCredentials,
	ListModels,
	RefreshModelKeys,
	RefreshModels,
} from "../effect-ui/AgentData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { SetupChoice } from "./session-setup-choice.ts"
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
const ModelCredential = Schema.NullOr(ProviderCredentialId)
const Name = Html.ref("SessionResourceSetup.name", "input")
const ModelId = Html.ref("SessionResourceSetup.model", "input")
const CreateTrigger = Html.ref("SessionResourceSetup.create", "button")
const CheckTrigger = Html.ref("SessionResourceSetup.check", "button")
const SignIn = Component.lazy("SessionSetupSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const Submission = Schema.Struct({
	body: Schema.String,
	key: Schema.String,
	outcomeUnknown: Schema.Boolean,
})
const Message = UiSchema.TaggedEnum({
	ChangedName: { name: Schema.String },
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
	Accepted: { id: Schema.String, signedOut: Schema.Boolean },
	Failed: { error: Schema.String, refused: Schema.Boolean, signedOut: Schema.Boolean },
	Authenticated: {},
	Check: {},
	Checked: { visible: Schema.NullOr(SetupChoice), signedOut: Schema.Boolean },
	UseExisting: {},
})
const Events = UiSchema.TaggedEnum({
	Started: { kind: Kind },
	Refused: { kind: Kind },
	Selected: { kind: Kind, choice: SetupChoice },
	Cancelled: { kind: Kind },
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
	static readonly layer = this.toLayer(({ kind, name, model, credential, instructions, key }) =>
		Effect.promise(async () => {
			try {
				const choice =
					kind === "agent"
						? await agentWrites.create(
								{
									name,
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
				return isAcceptedReceipt(error)
					? Message.Accepted({ id: error.id, signedOut: isSignedOut(error.cause) })
					: Message.Failed({
							error: errorMessage(error),
							refused: refused(error),
							signedOut: isSignedOut(error),
						})
			}
		}),
	)
}

class CheckChoice extends Command.Service<CheckChoice>()("dashboard/SessionCheckChoice", {
	args: { kind: Kind, id: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ kind, id }) =>
		Effect.promise(async () => {
			try {
				const visible =
					kind === "agent"
						? await checkfu.agents.retrieve(id)
						: await checkfu.environments.retrieve(id)
				return Message.Checked({ visible: setupChoiceOf(visible), signedOut: false })
			} catch (error) {
				return Message.Checked({ visible: null, signedOut: isSignedOut(error) })
			}
		}),
	)
}

export const SessionResourceSetup = Html.component({
	name: "SessionResourceSetup",
	props: Schema.Struct({
		kind: Kind,
		existing: Schema.NullOr(SetupChoice),
		optional: Schema.Boolean,
	}),
	model: Schema.Struct({
		name: Schema.String,
		model: Schema.String,
		credential: ModelCredential,
		instructions: Schema.String,
		finding: Schema.Boolean,
		modelSearch: Schema.String,
		pending: Schema.Boolean,
		submission: Schema.NullOr(Submission),
		receipt: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
		signInRequired: Schema.Boolean,
		addingCredential: Schema.Boolean,
	}),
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
				props.kind === "agent" && model.finding ? { search: model.modelSearch } : undefined,
			dropPrevious: true,
			debounce: "150 millis",
		},
	},
})
	.make({
		init: ($) => {
			const initial = {
				name: $.props.kind === "agent" ? "Assistant" : "Workspace",
				model: "",
				credential: null,
				instructions: "",
				finding: false,
				modelSearch: "",
				pending: false,
				submission: null,
				receipt: null,
				error: null,
				signInRequired: false,
				addingCredential: false,
			}
			return $.props.optional
				? $.set(initial).run(HtmlCommand.focus(Name, () => Component.noop))
				: initial
		},
		update: {
			ChangedName: ($, { name }) => $.evolve({ name }),
			ChangedModel: ($, { model }) => $.evolve({ model, modelSearch: model.trim() }),
			ChangedCredential: ($, { credential }) => $.evolve({ credential }),
			ChangedInstructions: ($, { instructions }) => $.evolve({ instructions }),
			FindModels: ($) =>
				$.model.finding
					? $.evolve({ finding: false })
					: $.evolve({ finding: true, modelSearch: "" }).run(
							HtmlCommand.focus(ModelId, () => Component.noop),
						),
			SelectedModel: ($, { model }) =>
				$.evolve({ model, finding: false }).run(HtmlCommand.focus(ModelId, () => Component.noop)),
			MoreModels: ($) => $.loadMore("models"),
			RetryModels: ($) =>
				valueOf($.queries.models)?.more._tag === "Failed"
					? $.loadMore("models")
					: $.run(RefreshModels.make({ search: $.model.modelSearch })),
			RefreshModelKeys: ($) => $.run(RefreshModelKeys.make()),
			AddCredential: ($) => $.evolve({ addingCredential: true }),
			CredentialAdded: ($, { id }) =>
				$.evolve({ addingCredential: false, credential: id }).run(
					RefreshModelKeys.make(),
					focusProviderKey(),
				),
			CredentialCanceled: ($) => $.evolve({ addingCredential: false }).run(focusProviderKey()),
			Cancel: ($) => {
				const { pending, receipt, submission } = $.model
				return pending || receipt !== null || submission?.outcomeUnknown === true
					? $.model
					: $.emit(Events.Cancelled({ kind: $.props.kind }))
			},
			Create: ($) => {
				const { kind } = $.props
				const { credential, pending, receipt, submission } = $.model
				const name = $.model.name.trim()
				const model = $.model.model.trim()
				if (pending || receipt !== null || name === "" || (kind === "agent" && model === "")) {
					return $.model
				}
				const instructions = $.model.instructions.trim() === "" ? null : $.model.instructions
				const body = JSON.stringify({ name, model, credential, instructions })
				const attempt =
					submission?.body === body
						? submission
						: { body, key: newIdempotencyKey(), outcomeUnknown: false }
				return $.evolve({ pending: true, submission: attempt, error: null })
					.emit(Events.Started({ kind }))
					.run(CreateChoice.make({ kind, name, model, credential, instructions, key: attempt.key }))
			},
			Saved: ($, { choice }) =>
				$.evolve({ pending: false, receipt: null, submission: null }).emit(
					Events.Selected({ kind: $.props.kind, choice }),
				),
			Accepted: ($, { id, signedOut }) =>
				$.evolve({ pending: false, receipt: id, signInRequired: signedOut }),
			Failed: ($, { error, refused, signedOut }) => {
				if (signedOut) {
					return $.evolve({ pending: false, signInRequired: true })
				}
				const previous = $.model.submission
				// A refused retry cannot establish whether the earlier create committed.
				const confirmedRefusal = refused && previous?.outcomeUnknown !== true
				const submission =
					previous === null || confirmedRefusal ? null : { ...previous, outcomeUnknown: true }
				const next = $.evolve({ pending: false, error, submission })
				return confirmedRefusal ? next.emit(Events.Refused({ kind: $.props.kind })) : next
			},
			Authenticated: ($) =>
				$.evolve({ signInRequired: false }).run(
					HtmlCommand.focus(
						$.model.receipt === null ? CreateTrigger : CheckTrigger,
						() => Component.noop,
					),
				),
			Check: ($) =>
				$.model.receipt === null || $.model.pending
					? $.model
					: $.evolve({ pending: true }).run(
							CheckChoice.make({ kind: $.props.kind, id: $.model.receipt }),
						),
			Checked: ($, { visible, signedOut }) =>
				visible !== null
					? $.evolve({ pending: false, receipt: null, submission: null }).emit(
							Events.Selected({ kind: $.props.kind, choice: visible }),
						)
					: $.evolve({ pending: false, signInRequired: signedOut }),
			UseExisting: ($) =>
				$.props.existing === null
					? $.model
					: $.emit(Events.Selected({ kind: $.props.kind, choice: $.props.existing })),
		},
		view: (
			h,
			{
				name,
				model,
				credential,
				instructions,
				finding,
				pending,
				submission,
				receipt,
				error,
				signInRequired,
				addingCredential,
			},
		) => {
			const { kind, optional } = h.props
			if (signInRequired) {
				return SignIn(h, {
					props: {
						embedded: true,
						idPrefix: `session-setup-${kind}-sign-in`,
						description:
							receipt === null
								? "Your draft is still here. Sign in again to continue setup."
								: `Your ${kind} was accepted. Sign in again to check whether it is ready.`,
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
			const blocked = pending || receipt !== null
			const unresolved = submission?.outcomeUnknown === true && !blocked
			const suggestions = valueOf(h.queries.models)
			const modelsFailed = errorOf(h.queries.models) !== undefined
			const retryModels = Button(h, { variant: "outline", size: "sm" })
				.on("click", Message.RetryModels())
				.children("Retry model suggestions")
			const modelResults = !finding
				? null
				: modelsFailed
					? Callout(h, "error", ["Could not load model suggestions. ", retryModels])
					: suggestions === undefined
						? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading models…")
						: suggestions.items.length === 0
							? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("No matching models.")
							: [
									h.ul
										.attrs({ "aria-label": "Model suggestions", ...sx(styles.modelResults) })
										.children(
											suggestions.items.map(({ id }) =>
												h.li.key(id).children(
													Button(h, { variant: "ghost", size: "sm", style: styles.modelOption })
														.on("click", Message.SelectedModel({ model: id }))
														.children(id),
												),
											),
										),
									suggestions.more._tag === "End"
										? null
										: suggestions.more._tag === "Failed"
											? retryModels
											: Button(h, { variant: "ghost", size: "sm" })
													.disabled(suggestions.more._tag === "Loading")
													.on("click", Message.MoreModels())
													.children("Load more models"),
								]
			return h.form
				.attrs(sx(styles.form))
				.on("submit", Message.Create())
				.children(
					h.h2.attrs(sx(ui.label)).children(optional ? `New ${kind}` : `Create your first ${kind}`),
					receipt === null
						? null
						: Callout(h, "info", [
								h.p
									.attr("role", "status")
									.children(`Change accepted for ${receipt}. It is not visible yet.`),
								h.div.attrs(sx(styles.row)).children(
									Button(h, { size: "sm", variant: "outline" })
										.ref(CheckTrigger)
										.disabled(pending)
										.on("click", Message.Check())
										.children(pending ? "Checking…" : "Check change"),
								),
							]),
					receipt === null || h.props.existing === null
						? null
						: Button(h, { variant: "outline" })
								.on("click", Message.UseExisting())
								.children(`Use another ${h.props.kind}`),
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
								? Field(
										h,
										{
											id: "session-setup-model",
											label: "Model",
											description: "Enter a model ID or browse this deployment’s catalog.",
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
								? h.div
										.attrs({ id: "session-setup-models", hidden: finding ? undefined : "" })
										.children(modelResults)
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
							.children(unresolved ? `Retry creating ${kind}` : `Create ${kind}`),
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
			CheckChoice.layer,
			AgentCredentials.layer,
			ListModels.layer,
			RefreshModelKeys.layer,
			RefreshModels.layer,
		]),
	)
