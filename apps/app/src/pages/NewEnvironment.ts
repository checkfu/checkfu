import { environmentWrites } from "../resource-writes-api.ts"
import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { DEFAULT_ENVIRONMENT_CONFIG } from "@checkfu/sdk/EnvironmentDefaults"
import type { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import { Command, Component, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { draftDiscardDialog } from "../effect-ui/DraftDiscardDialog.ts"
import {
	blockDraftNavigation,
	Navigate,
	RetryDiscardedNavigation,
} from "../effect-ui/Navigation.ts"
import {
	configInput,
	EMPTY_SETUP,
	networkDraft,
	networkInput,
	sameEnvironmentDraft,
	setupInput,
	setupNetworkingProblem,
} from "../environment-draft.ts"
import { EnvironmentHostFields } from "./EnvironmentHostFields.ts"
import { EnvironmentSetupFields } from "./EnvironmentSetupFields.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const SignIn = Component.lazy("NewEnvironmentSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

const styles = stylex.create({
	root: { display: "contents" },
	form: { maxWidth: "42rem" },
	fields: { display: "flex", flexDirection: "column", gap: space.xl, minWidth: 0 },
	section: { display: "grid", gap: space.lg, minWidth: 0 },
	details: {
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 35%, ${color.background})`,
		padding: space.lg,
	},
	columns: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 15rem), 1fr))",
		gap: space.lg,
	},
	sectionTitle: { fontWeight: 600, letterSpacing: "-0.015em" },
	option: { display: "flex", alignItems: "center", gap: space.md },
	actions: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: space.md },
})
const NetworkMode = Schema.Literals(["unrestricted", "limited"])
const Execution = Schema.Literals(["cloud", "self_hosted"] satisfies ReadonlyArray<
	EnvironmentConfig["type"]
>)
const PackageField = Schema.Literals(["apt", "npm", "pip", "cargo", "go", "script"])
const Draft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	execution: Execution,
	network: Schema.Struct({
		type: NetworkMode,
		hosts: Schema.Array(Schema.Struct({ key: Schema.Finite, value: Schema.String })),
		mcp: Schema.Boolean,
		packageManagers: Schema.Boolean,
	}),
	setup: Schema.Struct({
		apt: Schema.String,
		npm: Schema.String,
		pip: Schema.String,
		cargo: Schema.String,
		go: Schema.String,
		script: Schema.String,
	}),
})
const emptyDraft: typeof Draft.Type = {
	name: "",
	description: "",
	execution: "cloud",
	network: networkDraft(DEFAULT_ENVIRONMENT_CONFIG.networking),
	setup: EMPTY_SETUP,
}
const Submission = Schema.Struct({
	body: Schema.String,
	key: Schema.String,
})
const NewEnvironmentMessage = UiSchema.TaggedEnum({
	ClickedEnvironments: {},
	ReviewNavigation: { attempt: Router.Attempt },
	KeepEditing: {},
	Discard: {},
	RetryBlocked: {},
	FocusedDraft: {},
	Cancelled: {},
	ChangedName: { name: Schema.String },
	ChangedDescription: { description: Schema.String },
	ChangedExecution: { execution: Execution },
	ChangedNetwork: { type: NetworkMode },
	ChangedHosts: { hosts: Draft.fields.network.fields.hosts },
	ToggledMcp: { allowed: Schema.Boolean },
	ToggledPackageManagers: { allowed: Schema.Boolean },
	ChangedSetup: { field: PackageField, value: Schema.String },
	SubmittedEnvironment: {},
	SucceededCreateEnvironment: { id: Schema.String, archived: Schema.Boolean },
	FailedCreateEnvironment: { message: Schema.String, previous: Schema.NullOr(Submission) },
	LostSession: {},
	Authenticated: {},
})

const Events = UiSchema.TaggedEnum({
	Created: { id: Schema.String },
	Cancelled: {},
	ChangedCreate: { pending: Schema.Boolean, refresh: Schema.optionalKey(Schema.Boolean) },
})

class CreateEnvironment extends Command.Service<CreateEnvironment>()(
	"dashboard/CreateEnvironment",
	{
		args: { draft: Draft, previous: Schema.NullOr(Submission) },
		success: NewEnvironmentMessage,
	},
) {
	static readonly layer = this.toLayer(({ draft, previous }) =>
		Effect.promise(async () => {
			const body = {
				name: draft.name.trim(),
				description: draft.description || null,
				config: configInput(
					draft.execution === "cloud" ? networkInput(draft.network) : { type: "unrestricted" },
					setupInput(draft.setup),
					draft.execution,
				),
			}
			const json = JSON.stringify(body)
			const key = previous?.body === json ? previous.key : newIdempotencyKey()
			try {
				const saved = await environmentWrites.create(body, key)
				return NewEnvironmentMessage.SucceededCreateEnvironment({
					id: saved.id,
					archived: saved.archived_at !== null,
				})
			} catch (error) {
				if (isSignedOut(error)) {
					return NewEnvironmentMessage.LostSession()
				}
				const status = error instanceof ApiError ? error.status : 0
				return NewEnvironmentMessage.FailedCreateEnvironment({
					message: errorMessage(error),
					previous: status === 0 || status >= 500 ? { body: json, key } : previous,
				})
			}
		}),
	)
}

const EnvironmentName = Html.ref("NewEnvironmentName", "input")

export const NewEnvironment = Html.component({
	name: "NewEnvironment",
	props: Schema.Struct({
		embedded: Schema.optionalKey(Schema.Boolean),
		signedOut: Schema.optionalKey(Schema.Boolean),
	}),
	events: Events,
	model: Schema.Struct({
		draft: Draft,
		saving: Schema.Boolean,
		previous: Schema.NullOr(Submission),
		archived: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
		requiresSignIn: Schema.Boolean,
		draftOpen: Schema.Boolean,
		discard: Schema.NullOr(Router.Attempt),
		leaving: Schema.Boolean,
	}),
	message: NewEnvironmentMessage,
	restore: false,
})
	.make({
		init: ($) => {
			const initial = {
				draft: emptyDraft,
				saving: false,
				previous: null,
				archived: null,
				error: null,
				requiresSignIn: false,
				draftOpen: false,
				discard: null,
				leaving: false,
			}
			return $.props.embedded === true
				? $.set(initial).run(HtmlCommand.focus(EnvironmentName, () => Component.noop))
				: initial
		},
		subscriptions: ({ model, props }) => [
			props.embedded !== true &&
				!model.leaving &&
				(model.saving ||
					model.draft.execution !== emptyDraft.execution ||
					!sameEnvironmentDraft(model.draft, emptyDraft)) &&
				blockDraftNavigation("new-environment-draft", (attempt) =>
					NewEnvironmentMessage.ReviewNavigation({ attempt }),
				),
		],
		update: {
			ClickedEnvironments: ($) => $.run(Navigate.make({ href: "/environments" })),
			ReviewNavigation: ($, { attempt }) => $.evolve({ discard: attempt }),
			KeepEditing: ($) => $.evolve({ discard: null }),
			Discard: ($) => {
				const { discard, saving } = $.model
				return saving || discard === null
					? $.model
					: $.evolve({ discard: null, leaving: true }).run(
							RetryDiscardedNavigation.make({ attempt: discard }).pipe(
								Command.map((outcome) =>
									outcome === "navigated" ? Component.noop : NewEnvironmentMessage.RetryBlocked(),
								),
							),
						)
			},
			RetryBlocked: ($) => $.evolve({ leaving: false }),
			FocusedDraft: ($) =>
				$.model.draftOpen
					? $.model
					: $.evolve({ draftOpen: true }).emit(Events.ChangedCreate({ pending: true })),
			Cancelled: ($) => {
				return $.model.saving ? $.model : $.emit(Events.Cancelled())
			},
			ChangedName: ($, { name }) => $.evolve({ draft: (draft) => ({ ...draft, name }) }),
			ChangedDescription: ($, { description }) =>
				$.evolve({ draft: (draft) => ({ ...draft, description }) }),
			ChangedExecution: ($, { execution }) =>
				$.evolve({ draft: (draft) => ({ ...draft, execution }) }),
			ChangedNetwork: ($, { type }) =>
				$.evolve({ draft: (draft) => ({ ...draft, network: { ...draft.network, type } }) }),
			ChangedHosts: ($, { hosts }) =>
				$.evolve({
					draft: (draft) => ({ ...draft, network: { ...draft.network, hosts } }),
				}),
			ToggledMcp: ($, { allowed }) =>
				$.evolve({ draft: (draft) => ({ ...draft, network: { ...draft.network, mcp: allowed } }) }),
			ToggledPackageManagers: ($, { allowed }) =>
				$.evolve({
					draft: (draft) => ({ ...draft, network: { ...draft.network, packageManagers: allowed } }),
				}),
			ChangedSetup: ($, { field, value }) =>
				$.evolve({ draft: (draft) => ({ ...draft, setup: { ...draft.setup, [field]: value } }) }),
			SubmittedEnvironment: ($) => {
				const { saving, archived, draft, previous, requiresSignIn } = $.model
				return saving ||
					archived !== null ||
					requiresSignIn ||
					draft.name.trim() === "" ||
					(draft.execution === "cloud" && setupNetworkingProblem(draft) !== undefined)
					? $.model
					: $.evolve({ saving: true, error: null, requiresSignIn: false })
							.emit(Events.ChangedCreate({ pending: true }))
							.run(CreateEnvironment.make({ draft, previous }))
			},
			SucceededCreateEnvironment: ($, { id, archived }) => {
				if (!$.props.embedded) {
					return $.evolve({ saving: false, previous: null, discard: null, leaving: true }).run(
						Navigate.make({ href: `/environments/${encodeURIComponent(id)}` }),
					)
				}
				return archived
					? $.evolve({ saving: false, previous: null, archived: id })
					: $.evolve({ saving: false, previous: null }).emit(Events.Created({ id }))
			},
			FailedCreateEnvironment: ($, { message, previous }) =>
				$.evolve({ previous, saving: false, error: message }),
			LostSession: ($) => $.evolve({ saving: false, requiresSignIn: true }),
			Authenticated: ($) =>
				$.evolve({ requiresSignIn: false })
					.emit(Events.ChangedCreate({ pending: true, refresh: true }))
					.run(HtmlCommand.focus(EnvironmentName, () => Component.noop)),
		},
		view: (h, { draft, archived, saving, error, requiresSignIn, draftOpen, discard }) => {
			const frame = h.div.attrs(sx(styles.root))
			const draftReview =
				discard === null
					? null
					: draftDiscardDialog(h, {
							resource: "environment",
							closing: false,
							pending: saving,
							keepEditing: NewEnvironmentMessage.KeepEditing(),
							confirm: NewEnvironmentMessage.Discard(),
						})
			if (requiresSignIn || (archived === null && draftOpen && h.props.signedOut === true)) {
				return frame.children(
					draftReview,
					SignIn(h, {
						props: {
							embedded: true,
							idPrefix: "environment-create-sign-in",
							description: "Your Environment draft is still here. Sign in to continue.",
						},
						onEmit: () => NewEnvironmentMessage.Authenticated(),
						fallback: (result) => loadingPart(h, result, "sign-in"),
					}),
				)
			}
			const { execution, network, setup } = draft
			const blocked = saving || archived !== null
			const setupProblem = execution === "cloud" ? setupNetworkingProblem(draft) : undefined
			const sectionTitle = h.props.embedded ? h.h4 : h.h2
			const submit = Button(h, { type: "submit" })
				.disabled(blocked || setupProblem !== undefined)
				.children("Create environment")
			return frame.children(
				draftReview,
				archived === null
					? null
					: Callout(h, "info", [
							h.p
								.attr("role", "status")
								.children(
									h.code.attrs(sx(ui.breakAnywhere)).children(archived),
									": This environment is archived. Close setup to choose or create another environment.",
								),
						]),
				h.props.embedded
					? h.h3.attrs(sx(ui.label)).children("New environment")
					: PageHeader(h, {
							title: "New environment",
							description: "Configure the machines Sessions use for tools and code.",
							breadcrumb: [
								routeLink(h, "/environments", NewEnvironmentMessage.ClickedEnvironments()).children(
									"Environments",
								),
							],
						}),
				h.form
					.attrs(sx(styles.form))
					.on("focusin", NewEnvironmentMessage.FocusedDraft())
					.on("submit", NewEnvironmentMessage.SubmittedEnvironment())
					.children(
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(blocked)
							.children(
								h.section
									.attrs({
										"aria-labelledby": "environment-details-title",
										...sx(styles.section, styles.details),
									})
									.children(
										sectionTitle
											.attrs({ id: "environment-details-title", ...sx(styles.sectionTitle) })
											.children("Details"),
										h.div.attrs(sx(styles.columns)).children(
											Field(h, { id: "environment-name", label: "Name" }, (attrs) => [
												Input(h)
													.ref(EnvironmentName)
													.attrs({ ...attrs, required: "" })
													.value(draft.name)
													.on("input", ({ value }) =>
														NewEnvironmentMessage.ChangedName({ name: value }),
													),
											]),
											Field(h, { id: "environment-description", label: "Description" }, (attrs) => [
												Input(h)
													.attrs(attrs)
													.value(draft.description)
													.on("input", ({ value }) =>
														NewEnvironmentMessage.ChangedDescription({ description: value }),
													),
											]),
										),
									),
								h.section
									.attrs({ "aria-labelledby": "environment-machines-title", ...sx(styles.section) })
									.children(
										sectionTitle
											.attrs({ id: "environment-machines-title", ...sx(styles.sectionTitle) })
											.children("Machines"),
										h.div.attrs(sx(styles.columns)).children(
											Field(
												h,
												{
													id: "environment-execution",
													label: "Run machines on",
													...(execution === "self_hosted"
														? {
																description:
																	"Bring a Docker host. That host controls network access.",
															}
														: {}),
												},
												(attrs) => [
													Select(h)
														.attrs(attrs)
														.value(execution)
														.on("change", ({ value }) =>
															NewEnvironmentMessage.ChangedExecution({
																execution: value === "self_hosted" ? "self_hosted" : "cloud",
															}),
														)
														.children(
															h.option.attr("value", "cloud").children("Managed (default)"),
															h.option.attr("value", "self_hosted").children("Self-hosted runner"),
														),
												],
											),
											execution === "cloud"
												? Field(h, { id: "network-access", label: "Network access" }, (attrs) => [
														Select(h)
															.attrs(attrs)
															.value(network.type)
															.on("change", ({ value }) =>
																NewEnvironmentMessage.ChangedNetwork({
																	type: value === "limited" ? "limited" : "unrestricted",
																}),
															)
															.children(
																h.option
																	.attr("value", "unrestricted")
																	.children("Unrestricted (default)"),
																h.option.attr("value", "limited").children("Limited"),
															),
													])
												: null,
										),
										execution === "cloud" && network.type === "limited"
											? [
													EnvironmentHostFields(h, {
														id: "environment-create-hosts",
														hosts: network.hosts,
														change: (hosts) => NewEnvironmentMessage.ChangedHosts({ hosts }),
													}),
													h.div.attrs(sx(styles.columns)).children(
														h.label.attrs(sx(styles.option, ui.body)).children(
															h.input
																.attr("type", "checkbox")
																.checked(network.mcp)
																.on("change", ({ checked }) =>
																	NewEnvironmentMessage.ToggledMcp({ allowed: checked }),
																),
															"Allow MCP servers",
														),
														h.label.attrs(sx(styles.option, ui.body)).children(
															h.input
																.attr("type", "checkbox")
																.checked(network.packageManagers)
																.on("change", ({ checked }) =>
																	NewEnvironmentMessage.ToggledPackageManagers({
																		allowed: checked,
																	}),
																),
															"Allow package managers",
														),
													),
												]
											: null,
										EnvironmentSetupFields(h, {
											idPrefix: "environment-setup",
											setup,
											problem: setupProblem,
											change: (field, value) =>
												NewEnvironmentMessage.ChangedSetup({ field, value }),
										}),
									),
								error === null || archived !== null ? null : Callout(h, "error", [error]),
								h.props.embedded
									? submit
									: h.div
											.attrs(sx(styles.actions))
											.children(
												Button(h, { type: "button", variant: "outline" })
													.disabled(saving)
													.on("click", NewEnvironmentMessage.ClickedEnvironments())
													.children("Cancel"),
												submit,
											),
							),
					),
				h.props.embedded
					? Button(h, { variant: "ghost" })
							.disabled(saving)
							.on("click", NewEnvironmentMessage.Cancelled())
							.children("Cancel environment setup")
					: null,
			)
		},
	})
	.pipe(Component.provide([CreateEnvironment.layer, RetryDiscardedNavigation.layer]))
