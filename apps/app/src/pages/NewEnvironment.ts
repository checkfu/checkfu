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
import { checkfu, errorMessage, isAcceptedReceipt, isSignedOut, newIdempotencyKey } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import {
	configInput,
	EMPTY_SETUP,
	MANAGERS,
	networkDraft,
	networkInput,
	packageLines,
	setupInput,
} from "../environment-draft.ts"
import { signInSearch } from "../return-to.ts"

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
const Submission = Schema.Struct({ body: Schema.String, key: Schema.String })
const Receipt = Schema.Struct({
	id: Schema.String,
	result: Schema.Literals(["pending", "visible", "archived", "signed-out"]),
})
const NewEnvironmentMessage = UiSchema.TaggedEnum({
	ClickedEnvironments: {},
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
	FailedCreateEnvironment: { message: Schema.String, previous: Submission },
	LostSession: {},
	ClickedCheckReceipt: {},
	CheckedReceipt: { receipt: Receipt },
})

const Events = UiSchema.TaggedEnum({
	Created: { id: Schema.String },
	Cancelled: {},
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
				const saved = await checkfu.environments.create(body, key)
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
				return isSignedOut(error)
					? NewEnvironmentMessage.LostSession()
					: NewEnvironmentMessage.FailedCreateEnvironment({
							message: errorMessage(error),
							previous: { body: json, key },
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
	props: Schema.Struct({ embedded: Schema.optionalKey(Schema.Boolean) }),
	events: Events,
	model: Schema.Struct({
		draft: Draft,
		saving: Schema.Boolean,
		previous: Schema.NullOr(Submission),
		receipt: Schema.NullOr(Receipt),
		error: Schema.NullOr(Schema.String),
		requiresSignIn: Schema.Boolean,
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
			}
			return $.props.embedded === true
				? $.set(initial).run(HtmlCommand.focus(EnvironmentName, () => Component.noop))
				: initial
		},
		update: {
			ClickedEnvironments: ($) => $.run(Navigate.make({ href: "/environments" })),
			Cancelled: ($) => {
				const { saving, receipt } = $.model
				return saving || (receipt !== null && receipt.result !== "archived")
					? $.model
					: $.emit(Events.Cancelled())
			},
			UseReceipt: ($) => {
				const { receipt } = $.model
				return receipt?.result !== "visible" ? $.model : $.emit(Events.Created({ id: receipt.id }))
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
				const { saving, receipt, draft, previous } = $.model
				return saving || receipt !== null || draft.name.trim() === ""
					? $.model
					: $.evolve({ saving: true, error: null, requiresSignIn: false }).run(
							CreateEnvironment.make({ draft, previous }),
						)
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
			LostSession: ($) =>
				$.props.embedded
					? $.evolve({ saving: false, requiresSignIn: true })
					: $.evolve({ saving: false }).run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch("/environments/new")),
								replace: true,
							}),
						),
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
		view: (h, { draft, receipt, saving, error, requiresSignIn }) => {
			const { network, setup } = draft
			const blocked = saving || receipt !== null
			const canCancel = !saving && (receipt === null || receipt.result === "archived")
			const setupBlocked =
				network.type === "limited" &&
				!network.packageManagers &&
				MANAGERS.some(({ key }) => packageLines(setup[key]).length > 0)
			const checking = h.isRunning(CheckEnvironment)
			const signInLink = () =>
				h.a
					.attrs({
						href: "/sign-in",
						target: "_blank",
						rel: "noopener noreferrer",
						...sx(ui.underlined),
					})
					.children("Sign in (new tab)")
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
										: receipt.result === "signed-out"
											? "Sign in again before checking this change."
											: receipt.result === "archived"
												? "This environment is archived. Close setup to choose or create another environment."
												: "The change is not visible yet.",
								),
							h.div.attrs(sx(styles.receiptActions)).children(
								Button(h, { size: "sm", variant: "outline" })
									.disabled(checking)
									.on("click", NewEnvironmentMessage.ClickedCheckReceipt())
									.children(checking ? "Checking…" : "Check change"),
								receipt.result === "signed-out" ? signInLink() : null,
								receipt.result === "visible"
									? h.props.embedded
										? Button(h, { size: "sm" })
												.on("click", NewEnvironmentMessage.UseReceipt())
												.children("Use this environment")
										: h.a
												.attrs({
													href: `/environments/${encodeURIComponent(receipt.id)}`,
													...sx(ui.underlined),
												})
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
								h.div.attrs(sx(styles.section)).children(
									h.p
										.attrs(sx(ui.controlHint))
										.children(
											"Installed as root each time a session’s machine starts, including after it wakes from sleep, before the agent’s first command. Packages install first, then the script runs.",
										),
									...MANAGERS.map(({ key, label, example }) =>
										Field(
											h,
											{
												id: `environment-setup-${key}`,
												label,
												description: `One per line, such as ${example}.`,
											},
											(attrs) => [
												Textarea(h, { style: ui.code })
													.attrs({ ...attrs, "aria-label": label, rows: "2" })
													.value(setup[key])
													.on("input", ({ value }) =>
														NewEnvironmentMessage.ChangedSetup({ field: key, value }),
													),
											],
										),
									),
									setupBlocked
										? Callout(h, "error", [
												"This environment’s network blocks package managers, so these packages cannot install. Allow package managers, or remove the packages.",
											])
										: null,
									Field(
										h,
										{
											id: "environment-setup-script",
											label: "Setup script",
											description: "Bash, run after the packages install.",
										},
										(attrs) => [
											Textarea(h, { style: ui.code })
												.attrs({ ...attrs, "aria-label": "Setup script", rows: "4" })
												.value(setup.script)
												.on("input", ({ value }) =>
													NewEnvironmentMessage.ChangedSetup({ field: "script", value }),
												),
										],
									),
								),
								requiresSignIn
									? Callout(h, "error", [
											"Sign in again before creating the environment. ",
											signInLink(),
										])
									: error === null || receipt !== null
										? null
										: Callout(h, "error", [error]),
								Button(h, { type: "submit" }).disabled(blocked).children("Create environment"),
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
