import { environmentWrites } from "../resource-writes-api.ts"
import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, space } from "@checkfu/ui/tokens.stylex"
import { DEFAULT_ENVIRONMENT_CONFIG } from "@checkfu/sdk/EnvironmentDefaults"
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
import { routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import {
	configInput,
	EMPTY_SETUP,
	networkDraft,
	networkInput,
	setupInput,
	setupNetworkingProblem,
} from "../environment-draft.ts"
import { EnvironmentSetupFields } from "./EnvironmentSetupFields.ts"

const SignIn = Component.lazy("NewEnvironmentSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

const styles = stylex.create({
	root: { display: "contents" },
	form: { maxWidth: "42rem" },
	fields: { display: "flex", flexDirection: "column", gap: space.xl, minWidth: 0 },
	section: {
		display: "flex",
		flexDirection: "column",
		gap: space.xl,
		borderTopColor: color.border,
		borderTopWidth: 1,
		borderTopStyle: "solid",
		paddingTop: space.xl,
	},
	hosts: { display: "flex", flexDirection: "column", gap: space.md, minWidth: 0 },
	host: { display: "flex", alignItems: "flex-start", gap: space.md },
	option: { display: "flex", alignItems: "center", gap: space.md },
	receiptActions: { display: "flex", alignItems: "center", gap: space.lg, marginTop: space.md },
})
const NetworkMode = Schema.Literals(["unrestricted", "limited"])
const PackageField = Schema.Literals(["apt", "npm", "pip", "script"])
const Draft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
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
		script: Schema.String,
	}),
})
const Submission = Schema.Struct({
	body: Schema.String,
	key: Schema.String,
})
const Receipt = Schema.Struct({
	id: Schema.String,
	result: Schema.Literals(["pending", "visible", "archived", "signed-out"]),
})
const NewEnvironmentMessage = UiSchema.TaggedEnum({
	ClickedEnvironments: {},
	FocusedDraft: {},
	Cancelled: {},
	UseReceipt: {},
	ChangedName: { name: Schema.String },
	ChangedDescription: { description: Schema.String },
	ChangedNetwork: { type: NetworkMode },
	AddedHost: {},
	RemovedHost: { key: Schema.Finite },
	ChangedHost: { key: Schema.Finite, value: Schema.String },
	ToggledMcp: { allowed: Schema.Boolean },
	ToggledPackageManagers: { allowed: Schema.Boolean },
	ChangedSetup: { field: PackageField, value: Schema.String },
	SubmittedEnvironment: {},
	SucceededCreateEnvironment: { id: Schema.String, archived: Schema.Boolean },
	AcceptedCreateEnvironment: { receipt: Receipt },
	FailedCreateEnvironment: { message: Schema.String, previous: Schema.NullOr(Submission) },
	LostSession: {},
	Authenticated: {},
	ClickedCheckReceipt: {},
	CheckedReceipt: { receipt: Receipt },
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
				config: configInput(networkInput(draft.network), setupInput(draft.setup)),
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
				if (isAcceptedReceipt(error)) {
					return NewEnvironmentMessage.AcceptedCreateEnvironment({
						receipt: {
							id: error.id,
							result: isSignedOut(error.cause) ? "signed-out" : "pending",
						},
					})
				}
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

class CheckEnvironment extends Command.Service<CheckEnvironment>()("dashboard/CheckEnvironment", {
	args: { id: Schema.String, requireActive: Schema.Boolean },
	success: NewEnvironmentMessage,
}) {
	static readonly layer = this.toLayer(({ id, requireActive }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.environments.retrieve(id, signal),
			catch: (error) => (isSignedOut(error) ? ("signed-out" as const) : ("pending" as const)),
		}).pipe(
			Effect.match({
				onSuccess: (environment) =>
					NewEnvironmentMessage.CheckedReceipt({
						receipt: {
							id,
							result: requireActive && environment.archived_at !== null ? "archived" : "visible",
						},
					}),
				onFailure: (result) => NewEnvironmentMessage.CheckedReceipt({ receipt: { id, result } }),
			}),
		),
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
		receipt: Schema.NullOr(Receipt),
		error: Schema.NullOr(Schema.String),
		requiresSignIn: Schema.Boolean,
		draftOpen: Schema.Boolean,
	}),
	message: NewEnvironmentMessage,
	restore: false,
})
	.make({
		init: ($) => {
			const initial = {
				draft: {
					name: "",
					description: "",
					network: networkDraft(DEFAULT_ENVIRONMENT_CONFIG.networking),
					setup: EMPTY_SETUP,
				},
				saving: false,
				previous: null,
				receipt: null,
				error: null,
				requiresSignIn: false,
				draftOpen: false,
			}
			return $.props.embedded === true
				? $.set(initial).run(HtmlCommand.focus(EnvironmentName, () => Component.noop))
				: initial
		},
		update: {
			ClickedEnvironments: ($) => $.run(Navigate.make({ href: "/environments" })),
			FocusedDraft: ($) =>
				$.model.draftOpen
					? $.model
					: $.evolve({ draftOpen: true }).emit(Events.ChangedCreate({ pending: true })),
			Cancelled: ($) => {
				const { saving, receipt } = $.model
				return saving || (receipt !== null && receipt.result !== "archived")
					? $.model
					: $.emit(Events.Cancelled())
			},
			UseReceipt: ($) => {
				const { receipt } = $.model
				if (receipt?.result !== "visible") {
					return $.model
				}
				return $.props.embedded
					? $.emit(Events.Created({ id: receipt.id }))
					: $.run(Navigate.make({ href: `/environments/${encodeURIComponent(receipt.id)}` }))
			},
			ChangedName: ($, { name }) => $.evolve({ draft: (draft) => ({ ...draft, name }) }),
			ChangedDescription: ($, { description }) =>
				$.evolve({ draft: (draft) => ({ ...draft, description }) }),
			ChangedNetwork: ($, { type }) =>
				$.evolve({ draft: (draft) => ({ ...draft, network: { ...draft.network, type } }) }),
			AddedHost: ($) =>
				$.evolve({
					draft: ({ network, ...draft }) => ({
						...draft,
						network: {
							...network,
							hosts: [...network.hosts, { key: (network.hosts.at(-1)?.key ?? -1) + 1, value: "" }],
						},
					}),
				}),
			RemovedHost: ($, { key }) =>
				$.evolve({
					draft: ({ network, ...draft }) => ({
						...draft,
						network: { ...network, hosts: network.hosts.filter((host) => host.key !== key) },
					}),
				}),
			ChangedHost: ($, { key, value }) =>
				$.evolve({
					draft: ({ network, ...draft }) => ({
						...draft,
						network: {
							...network,
							hosts: network.hosts.map((host) => (host.key === key ? { key, value } : host)),
						},
					}),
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
				const { saving, receipt, draft, previous, requiresSignIn } = $.model
				return saving ||
					receipt !== null ||
					requiresSignIn ||
					draft.name.trim() === "" ||
					setupNetworkingProblem(draft) !== undefined
					? $.model
					: $.evolve({ saving: true, error: null, requiresSignIn: false })
							.emit(Events.ChangedCreate({ pending: true }))
							.run(CreateEnvironment.make({ draft, previous }))
			},
			SucceededCreateEnvironment: ($, { id, archived }) => {
				const done = $.evolve({ saving: false, previous: null })
				if (!$.props.embedded) {
					return done.run(Navigate.make({ href: `/environments/${encodeURIComponent(id)}` }))
				}
				return archived
					? $.evolve({ saving: false, previous: null, receipt: { id, result: "archived" } })
					: done.emit(Events.Created({ id }))
			},
			AcceptedCreateEnvironment: ($, { receipt }) => $.evolve({ receipt, saving: false }),
			FailedCreateEnvironment: ($, { message, previous }) =>
				$.evolve({ previous, saving: false, error: message }),
			LostSession: ($) => $.evolve({ saving: false, requiresSignIn: true }),
			Authenticated: ($) => {
				const { receipt } = $.model
				if (receipt?.result === "signed-out") {
					return $.evolve({ receipt: { ...receipt, result: "pending" } })
						.emit(Events.ChangedCreate({ pending: true, refresh: true }))
						.run(
							CheckEnvironment.make({ id: receipt.id, requireActive: $.props.embedded === true }),
						)
				}
				return $.evolve({ requiresSignIn: false })
					.emit(Events.ChangedCreate({ pending: true, refresh: true }))
					.run(HtmlCommand.focus(EnvironmentName, () => Component.noop))
			},
			ClickedCheckReceipt: ($) =>
				$.model.receipt === null
					? $.model
					: $.run(
							CheckEnvironment.make({
								id: $.model.receipt.id,
								requireActive: $.props.embedded === true,
							}),
						),
			CheckedReceipt: ($, { receipt }) => $.evolve({ receipt }),
		},
		view: (h, { draft, receipt, saving, error, requiresSignIn, draftOpen }) => {
			if (
				requiresSignIn ||
				receipt?.result === "signed-out" ||
				(receipt === null && draftOpen && h.props.signedOut === true)
			) {
				return SignIn(h, {
					props: {
						embedded: true,
						idPrefix: "environment-create-sign-in",
						description:
							receipt?.result === "signed-out"
								? "Your Environment was accepted. Sign in to check it."
								: "Your Environment draft is still here. Sign in to continue.",
					},
					onEmit: () => NewEnvironmentMessage.Authenticated(),
					fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
				})
			}
			const { network, setup } = draft
			const blocked = saving || receipt !== null
			const canCancel = !saving && (receipt === null || receipt.result === "archived")
			const setupProblem = setupNetworkingProblem(draft)
			const checking = h.isRunning(CheckEnvironment)
			return h.div.attrs(sx(styles.root)).children(
				receipt === null
					? null
					: Callout(h, "info", [
							h.p
								.attr("role", "status")
								.children(
									"Change accepted for ",
									h.code.attrs(sx(ui.breakAnywhere)).children(receipt.id),
									". ",
									receipt.result === "visible"
										? "The change is now visible."
										: receipt.result === "archived"
											? "This environment is archived. Close setup to choose or create another environment."
											: "The change is not visible yet.",
								),
							h.div.attrs(sx(styles.receiptActions)).children(
								Button(h, { size: "sm", variant: "outline" })
									.disabled(checking)
									.on("click", NewEnvironmentMessage.ClickedCheckReceipt())
									.children(checking ? "Checking…" : "Check change"),
								receipt.result === "visible"
									? h.props.embedded
										? Button(h, { size: "sm" })
												.on("click", NewEnvironmentMessage.UseReceipt())
												.children("Use this environment")
										: routeLink(
												h,
												`/environments/${encodeURIComponent(receipt.id)}`,
												NewEnvironmentMessage.UseReceipt(),
											)
												.attrs(sx(ui.underlined))
												.children("Open environment")
									: null,
							),
						]),
				h.props.embedded
					? h.h3.attrs(sx(ui.label)).children("New environment")
					: PageHeader(h, {
							title: "New environment",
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
								Field(h, { id: "environment-name", label: "Name" }, (attrs) => [
									Input(h)
										.ref(EnvironmentName)
										.attrs({ ...attrs, required: "" })
										.value(draft.name)
										.on("input", ({ value }) => NewEnvironmentMessage.ChangedName({ name: value })),
								]),
								Field(h, { id: "environment-description", label: "Description" }, (attrs) => [
									Input(h)
										.attrs(attrs)
										.value(draft.description)
										.on("input", ({ value }) =>
											NewEnvironmentMessage.ChangedDescription({ description: value }),
										),
								]),
								h.div.attrs(sx(styles.section)).children(
									Field(h, { id: "network-access", label: "Network access" }, (attrs) => [
										Select(h)
											.attrs(attrs)
											.value(network.type)
											.on("change", ({ value }) =>
												NewEnvironmentMessage.ChangedNetwork({
													type: value === "limited" ? "limited" : "unrestricted",
												}),
											)
											.children(
												h.option.attr("value", "unrestricted").children("Unrestricted (default)"),
												h.option.attr("value", "limited").children("Limited"),
											),
									]),
									network.type === "limited"
										? [
												h.fieldset.attrs(sx(styles.hosts)).children(
													h.legend.attrs(sx(ui.label)).children("Allowed hosts"),
													network.hosts.map(({ key, value }, index) =>
														h.div
															.key(String(key))
															.attrs(sx(styles.host))
															.children(
																Textarea(h, { style: ui.code })
																	.attrs({ "aria-label": `Allowed host ${index + 1}`, rows: "1" })
																	.value(value)
																	.on("input", ({ value }) =>
																		NewEnvironmentMessage.ChangedHost({ key, value }),
																	),
																Button(h, { size: "sm", variant: "outline" })
																	.attr("aria-label", `Remove allowed host ${index + 1}`)
																	.on("click", NewEnvironmentMessage.RemovedHost({ key }))
																	.children("Remove"),
															),
													),
													Button(h, { size: "sm", variant: "outline" })
														.on("click", NewEnvironmentMessage.AddedHost())
														.children("Add host"),
												),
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
															NewEnvironmentMessage.ToggledPackageManagers({ allowed: checked }),
														),
													"Allow package managers",
												),
											]
										: null,
								),
								EnvironmentSetupFields(h, {
									idPrefix: "environment-setup",
									setup,
									problem: setupProblem,
									change: (field, value) => NewEnvironmentMessage.ChangedSetup({ field, value }),
								}),
								error === null || receipt !== null ? null : Callout(h, "error", [error]),
								Button(h, { type: "submit" })
									.disabled(blocked || setupProblem !== undefined)
									.children("Create environment"),
							),
					),
				h.props.embedded
					? Button(h, { variant: "ghost" })
							.disabled(!canCancel)
							.on("click", NewEnvironmentMessage.Cancelled())
							.children("Cancel environment setup")
					: null,
			)
		},
	})
	.pipe(Component.provide([CreateEnvironment.layer, CheckEnvironment.layer]))
