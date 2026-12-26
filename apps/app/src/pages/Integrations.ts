import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { PendingBlock } from "@checkfu/ui/pending-block"
import { PageHeader } from "@checkfu/ui/collection"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { catalogWebhookSource, ReadCatalogWebhook } from "../effect-ui/CatalogWebhook.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import {
	EndpointAutomationChoices,
	InboundEndpoint,
	InboundSource,
	ListIncomingEndpoints,
	ReadEndpointUrl,
	ReloadEndpointAutomationChoices,
	ReloadIncomingEndpoints,
} from "../effect-ui/InboundData.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { inboundWebhookEvents } from "@checkfu/sdk/InboundEventChoices"
import { CustomWebhookVerificationKind, isEndpointWebhookSource } from "@checkfu/sdk/InboundSources"
import { isSource, newEventAutomationHref, sources } from "../incoming-setup-paths.ts"
import {
	createBinding,
	isUnconfirmedEndpointCreate,
	isCustomWebhookVerification,
	customWebhookOptions,
	revealsSigningSecret,
	revokeBinding,
	verificationOf,
} from "../inbound-endpoints.ts"
import { distinctOptionLabels } from "../option-labels.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"

const Setup = Component.lazy("InboundSetup", () =>
	import("./InboundSetup.ts").then(({ InboundSetup }) => InboundSetup),
)
const InboundReceiptSteps = Component.lazy("InboundReceiptSteps", () =>
	import("./InboundReceiptSteps.ts").then(({ InboundReceiptSteps }) => InboundReceiptSteps),
)
const RegisterEndpoint = Component.lazy("RegisterEndpoint", () =>
	import("./RegisterEndpoint.ts").then(({ RegisterEndpoint }) => RegisterEndpoint),
)
const CustomWebhookFields = Component.lazy("CustomWebhookFields", () =>
	import("./CustomWebhookFields.ts").then(({ CustomWebhookFields }) => CustomWebhookFields),
)
const CustomWebhookSample = Component.lazy("CustomWebhookSample", () =>
	import("./CustomWebhookSample.ts").then(({ CustomWebhookSample }) => CustomWebhookSample),
)
const styles = stylex.create({
	root: { display: "flex", flexDirection: "column", gap: space.xl, maxWidth: "48rem" },
	stack: { display: "flex", flexDirection: "column", gap: space.md, minWidth: 0 },
	row: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.md,
		alignItems: "center",
		justifyContent: "space-between",
	},
	actions: { display: "flex", flexWrap: "wrap", gap: space.md },
	copyField: {
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr) auto",
		alignItems: "center",
		gap: space.sm,
	},
	editor: { maxWidth: "36rem" },
	card: {
		borderColor: color.border,
		borderWidth: 1,
		borderStyle: "solid",
		borderRadius: radius.lg,
		padding: space.lg,
	},
})
const RevokeTrigger = Html.ref("Integrations.revokeTrigger", "button")
const EndpointInventory = Html.ref("Integrations.endpointInventory", "h2")
const Reveal = Schema.Struct({
	...InboundEndpoint.fields,
	event: Schema.optionalKey(Schema.String),
	source_account: Schema.optionalKey(Schema.String),
	secret: Schema.NullOr(Schema.Redacted(Schema.String)),
})
const Fields = Schema.Record(Schema.String, Schema.String)
const WebhookSample = Schema.Struct({
	kind: Schema.NullOr(CustomWebhookVerificationKind),
	options: Fields,
	event: Schema.optionalKey(Schema.String),
})
const Message = UiSchema.TaggedEnum({
	SelectedSource: { type: InboundSource },
	SelectedVerification: { verification: Schema.NullOr(CustomWebhookVerificationKind) },
	SelectedAutomation: { id: Schema.String },
	ToggleManualAutomation: {},
	ToggleEndpointScope: {},
	Create: { fields: Fields },
	OpenWebhookSample: WebhookSample.fields,
	CloseWebhookSample: {},
	Created: { reveal: Reveal },
	CreateUncertain: { id: Schema.NullOr(Schema.String) },
	RefreshEndpoints: {},
	AllowReplacement: {},
	Clear: {},
	RequestedRevoke: { id: Schema.String },
	CancelRevoke: {},
	Revoke: {},
	Revoked: { id: Schema.String, cleanupUncertain: Schema.Boolean },
	Failed: { message: Schema.String, action: Schema.Literals(["create", "revoke"]) },
	Retry: {},
	More: {},
	MoreAutomations: {},
	RetryAutomations: {},
	Navigate: { href: Schema.String },
})
const chooseAutomation = ({ value }: { readonly value: string }) =>
	Message.SelectedAutomation({ id: value })
const destinationKey = (selected: string | undefined) =>
	selected === undefined ? {} : { selected }
const fieldConfigurations: Partial<
	Record<typeof InboundSource.Type, ReadonlyArray<readonly [name: string, label: string]>>
> = {
	github: [["repository_id", "Repository ID"]],
	linear: [["organization_id", "Organization ID"]],
	notion: [["workspace_id", "Workspace ID"]],
}

class Create extends Command.Service<Create>()("dashboard/CreateIncomingEndpoint", {
	args: { type: InboundSource, fields: Fields },
	success: Message,
	invalidates: () => [ListIncomingEndpoints.entry({})],
}) {
	static readonly layer = this.toLayer(({ type, fields }) =>
		Effect.promise(async (signal) => {
			try {
				const saved = await createBinding({ ...fields, type }, signal)
				const verification = verificationOf(saved)
				return Message.Created({
					reveal: {
						id: saved.id,
						type: saved.type,
						automation_id: saved.automation_id,
						path: saved.path,
						...(saved.catalog_source === undefined ? {} : { catalog_source: saved.catalog_source }),
						...(verification === undefined ? {} : { verification_kind: verification }),
						...(saved.source_account === undefined ? {} : { source_account: saved.source_account }),
						...(saved.event === undefined ? {} : { event: saved.event }),
						secret: saved.signing_secret === undefined ? null : Redacted.make(saved.signing_secret),
					},
				})
			} catch (error) {
				if (isUnconfirmedEndpointCreate(error)) {
					return Message.CreateUncertain({ id: error.id })
				}
				return Message.Failed({ action: "create", message: errorMessage(error) })
			}
		}),
	)
}
class Revoke extends Command.Service<Revoke>()("dashboard/RevokeIncomingEndpoint", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => [ListIncomingEndpoints.entry({})],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				const revoked = await revokeBinding(id, signal)
				return Message.Revoked({
					id,
					cleanupUncertain: revoked.subscription_cleanup === "uncertain",
				})
			} catch (error) {
				return Message.Failed({ action: "revoke", message: errorMessage(error) })
			}
		}),
	)
}

const endpointHref = (endpoint: typeof InboundEndpoint.Type, origin: string | undefined) =>
	origin === undefined ? endpoint.path : new URL(endpoint.path, origin).href
const setupProvider = ({
	type,
	catalog_source,
	verification_kind,
}: typeof InboundEndpoint.Type) => {
	if (catalog_source !== undefined || verification_kind !== undefined) {
		return "webhook" as const
	}
	return type === "linear" || type === "notion" || isEndpointWebhookSource(type) ? type : undefined
}
const registrationEnabled = (source: string) => source !== "webhook" && source !== "notion"

const automationHref = ({ automation_id }: Pick<typeof InboundEndpoint.Type, "automation_id">) =>
	`/automations/${encodeURIComponent(automation_id)}`

export const Integrations = Html.component({
	name: "Integrations",
	props: Schema.Struct({
		source: Schema.optionalKey(Schema.String),
		automation: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		source: InboundSource,
		verification: Schema.NullOr(CustomWebhookVerificationKind),
		automation: Schema.String,
		manualAutomation: Schema.Boolean,
		automationEndpointsOnly: Schema.Boolean,
		version: Schema.Int,
		webhookSample: Schema.NullOr(WebhookSample),
		reveal: Schema.NullOr(Reveal),
		creating: Schema.Boolean,
		createError: Schema.NullOr(Schema.String),
		createRecovery: Schema.NullOr(Schema.Struct({ id: Schema.NullOr(Schema.String) })),
		revokeTarget: Schema.NullOr(Schema.String),
		revoking: Schema.Boolean,
		revokeError: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		catalog: {
			query: ReadCatalogWebhook,
			args: ({ props }) => {
				const source = catalogWebhookSource(props.source)
				return source === undefined ? undefined : { source }
			},
		},
		endpoints: { query: ListIncomingEndpoints, args: () => ({}) },
		destination: {
			query: EndpointAutomationChoices,
			args: ({ props: { automation } }) => destinationKey(automation),
		},
		api: { query: ReadEndpointUrl, args: () => ({}) },
	},
})
	.make({
		init: ({ props }) => ({
			source: props.source !== undefined && isSource(props.source) ? props.source : "webhook",
			verification: null,
			automation: props.automation ?? "",
			manualAutomation: false,
			automationEndpointsOnly: props.automation !== undefined,
			version: 0,
			webhookSample: null,
			reveal: null,
			creating: false,
			createError: null,
			createRecovery: null,
			revokeTarget: null,
			revoking: false,
			revokeError: null,
		}),
		update: {
			SelectedSource: ($, { type }) => $.evolve({ source: type, webhookSample: null }),
			SelectedVerification: ($, { verification }) =>
				$.evolve({ verification, webhookSample: null }),
			SelectedAutomation: ($, { id }) => $.evolve({ automation: id }),
			ToggleManualAutomation: ($) => $.evolve({ manualAutomation: !$.model.manualAutomation }),
			ToggleEndpointScope: ($) =>
				$.evolve({ automationEndpointsOnly: !$.model.automationEndpointsOnly }),
			OpenWebhookSample: ($, { event, kind, options }) =>
				$.model.source === "webhook" && $.model.verification === kind
					? $.evolve({
							webhookSample: { kind, options, ...(event === undefined ? {} : { event }) },
						})
					: $.model,
			CloseWebhookSample: ($) => $.evolve({ webhookSample: null }),
			Create: ($, { fields }) =>
				$.model.creating || $.model.createRecovery !== null || $.model.reveal !== null
					? $.model
					: $.evolve({ creating: true, createError: null }).run(
							Create.make({ type: $.model.source, fields }),
						),
			Created: ($, { reveal }) =>
				$.evolve({ reveal, creating: false, version: $.model.version + 1, webhookSample: null }),
			CreateUncertain: ($, { id }) => $.evolve({ creating: false, createRecovery: { id } }),
			RefreshEndpoints: ($) => $.run(ReloadIncomingEndpoints.make()),
			AllowReplacement: ($) => $.evolve({ createRecovery: null }),
			Clear: ($) =>
				$.evolve({ reveal: null }).run(HtmlCommand.focus(EndpointInventory, () => Component.noop)),
			RequestedRevoke: ($, { id }) =>
				$.model.revoking ? $.model : $.evolve({ revokeTarget: id, revokeError: null }),
			CancelRevoke: ($) =>
				$.model.revoking || $.model.revokeTarget === null
					? $.model
					: $.evolve({ revokeTarget: null, revokeError: null }).run(
							HtmlCommand.focus(RevokeTrigger.at($.model.revokeTarget), () => Component.noop),
						),
			Revoke: ($) =>
				$.model.revokeTarget === null || $.model.revoking
					? $.model
					: $.evolve({ revoking: true, revokeError: null }).run(
							Revoke.make({ id: $.model.revokeTarget }),
						),
			Revoked: ($, { id, cleanupUncertain }) =>
				$.evolve({
					revokeTarget: null,
					revoking: false,
					revokeError: cleanupUncertain
						? "The endpoint is revoked. Check the vendor and remove the subscription if it is still active."
						: null,
					reveal: $.model.reveal?.id === id ? null : $.model.reveal,
				}),
			Failed: ($, { message, action }) =>
				action === "create"
					? $.evolve({ creating: false, createError: message })
					: $.evolve({ revoking: false, revokeError: message }),
			Retry: ($) =>
				valueOf($.queries.endpoints)?.more._tag === "Failed"
					? $.loadMore("endpoints")
					: $.run(ReloadIncomingEndpoints.make()),
			More: ($) => $.loadMore("endpoints"),
			MoreAutomations: ($) => $.loadMore("destination"),
			RetryAutomations: ($) =>
				valueOf($.queries.destination)?.more._tag === "Failed"
					? $.loadMore("destination")
					: $.run(ReloadEndpointAutomationChoices.make(destinationKey($.props.automation))),
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		},
		view: (
			h,
			{
				source,
				verification,
				automation,
				manualAutomation,
				automationEndpointsOnly,
				version,
				webhookSample,
				reveal,
				creating,
				createError,
				createRecovery,
				revokeTarget,
				revoking,
				revokeError,
			},
		) => {
			const page = valueOf(h.queries.endpoints)
			const url = valueOf(h.queries.api)
			const error = errorOf(h.queries.endpoints)
			const catalogSource = catalogWebhookSource(h.props.source)
			const catalog = valueOf(h.queries.catalog) ?? undefined
			const events = catalog?.events ?? inboundWebhookEvents[source]
			const nameFor = ({ type, catalog_source, verification_kind }: typeof InboundEndpoint.Type) =>
				verification_kind !== undefined
					? verification_kind === "shared_token"
						? "Shared token webhook"
						: "Custom HMAC webhook"
					: catalog_source === undefined
						? sources[type]
						: catalog_source === catalogSource
							? (catalog?.name ?? catalog_source)
							: catalog_source
			const destinationPage = valueOf(h.queries.destination)
			const revealedEndpoint =
				reveal === null ? undefined : page?.items.find(({ id }) => id === reveal.id)
			const destinations = destinationPage?.items ?? []
			const destination = destinations.find(({ id }) => id === automation)
			const scoped = automationEndpointsOnly && automation !== ""
			const endpoints = scoped
				? page?.items.filter((binding) => binding.automation_id === automation)
				: page?.items
			const destinationHref = automationHref({ automation_id: automation })
			const labelFor = distinctOptionLabels(
				destinations.map(({ id, name }) => ({ id, text: name })),
			)
			const destinationFailed =
				errorOf(h.queries.destination) !== undefined || destinationPage?.more._tag === "Failed"
			const createAutomation = newEventAutomationHref(
				catalogSource === undefined ? source : `catalog:${catalogSource}`,
			)
			const navigate = (href: string) => Message.Navigate({ href })
			const copyField = (
				field: { id: string; label: string; description?: string },
				value: string | Redacted.Redacted<string>,
				copyLabel: string,
			) =>
				Field(h, field, (attrs) => [
					h.div.attrs(sx(styles.copyField)).children(
						Input(h)
							.attrs({ ...attrs, readonly: "", autocomplete: "off", spellcheck: "false" })
							.value(typeof value === "string" ? value : Redacted.value(value)),
						CopyButton(h, { key: field.id, props: { value, label: copyLabel } }),
					),
				])
			const displayUrl = (entry: typeof InboundEndpoint.Type, id: string) =>
				copyField(
					{ id, label: url === undefined ? "Endpoint path" : "Endpoint URL" },
					endpointHref(entry, url),
					url === undefined ? "Copy endpoint path" : "Copy endpoint URL",
				)
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "Integrations",
					description: "Receive events. Manage tool connections in Vaults.",
					actions: [
						actionLink(
							h,
							"/integrations?view=catalog",
							navigate("/integrations?view=catalog"),
							"default",
						).children("Browse catalog"),
						actionLink(h, "/vaults", navigate("/vaults"), "outline").children("Vaults"),
					],
				}),
				h.form
					.key(String(version))
					.attrs(sx(styles.card, styles.editor))
					.on("submit", ({ fields }) => {
						if (fields["checkfu_verify_capture"] !== "yes") {
							return Message.Create({ fields })
						}
						const event = fields["event"]
						return Message.OpenWebhookSample({
							kind: verification,
							options: customWebhookOptions(fields),
							...(event ? { event } : {}),
						})
					})
					.children(
						h.fieldset
							.attrs(sx(styles.stack))
							.disabled(
								creating ||
									createRecovery !== null ||
									reveal !== null ||
									(catalogSource !== undefined && catalog === undefined),
							)
							.children(
								h.h2.attrs(sx(ui.label)).children("Add an incoming endpoint"),
								catalogSource === undefined
									? Field(h, { id: "incoming-source", label: "Source" }, (attrs) => [
											Select(h)
												.attrs(attrs)
												.value(source)
												.on("change", ({ value }) =>
													isSource(value) ? Message.SelectedSource({ type: value }) : undefined,
												)
												.children(
													Object.entries(sources).map(([type, name]) =>
														h.option.key(type).attr("value", type).children(name),
													),
												),
										])
									: [
											h.input
												.attr("type", "hidden")
												.attr("name", "catalog_source")
												.value(catalogSource),
											catalog === undefined
												? h.p
														.attr("role", "status")
														.children(
															h.queries.catalog.waiting
																? "Loading webhook setup…"
																: "This catalog webhook is unavailable.",
														)
												: h.p.attrs(sx(ui.label)).children(catalog.name),
											catalog?.requires === undefined
												? null
												: h.p.attrs(sx(ui.hint)).children(catalog.requires),
										],
								source === "webhook" && catalogSource === undefined
									? [
											Field(h, { id: "incoming-verification", label: "Verification" }, (attrs) => [
												Select(h)
													.attrs({ ...attrs, name: "verification_kind" })
													.value(verification ?? "standard_webhooks")
													.on("change", ({ value }) =>
														Message.SelectedVerification({
															verification: isCustomWebhookVerification(value) ? value : null,
														}),
													)
													.children(
														h.option
															.attr("value", "standard_webhooks")
															.children("Standard Webhooks"),
														h.option.attr("value", "hmac_header").children("Custom HMAC header"),
														h.option.attr("value", "shared_token").children("Shared token"),
													),
											]),
											verification === null
												? null
												: CustomWebhookFields(h, {
														props: { kind: verification },
														key: verification,
													}),
										]
									: null,
								Field(
									h,
									{
										id: "incoming-automation-id",
										label: "Automation",
										description:
											destination === undefined
												? "The automation supplies the agent, environment, and task for each run."
												: `This endpoint starts ${destination.name}.`,
									},
									(attrs) => {
										const field = { ...attrs, name: "automation_id", required: "" }
										return manualAutomation
											? [
													Input(h)
														.key("automation-id")
														.attrs(field)
														.value(automation)
														.on("input", chooseAutomation),
												]
											: [
													Select(h)
														.key("automation-picker")
														.attrs(field)
														.value(automation)
														.on("change", chooseAutomation)
														.children(
															h.option
																.attr("value", "")
																.selected(automation === "")
																.children("Choose an automation"),
															automation !== "" && destination === undefined
																? h.option
																		.attr("value", automation)
																		.selected(true)
																		.children(automation)
																: null,
															destinations.map(({ id, name }) =>
																h.option
																	.key(id)
																	.attr("value", id)
																	.selected(id === automation)
																	.children(labelFor({ id, text: name })),
															),
														),
												]
									},
								),
								Button(h, { type: "button", size: "sm", variant: "ghost" })
									.on("click", Message.ToggleManualAutomation())
									.children(
										manualAutomation ? "Choose an automation by name" : "Enter an automation ID",
									),
								manualAutomation || !destinationFailed
									? null
									: Callout(h, "error", [
											"Could not load automations. You can enter an automation ID. ",
											Button(h, { type: "button", size: "sm", variant: "outline" })
												.on("click", Message.RetryAutomations())
												.children("Retry loading automations"),
										]),
								manualAutomation ||
									destinationFailed ||
									destinationPage === undefined ||
									destinationPage.more._tag === "End"
									? null
									: Button(h, { type: "button", size: "sm", variant: "outline" })
											.disabled(destinationPage.more._tag === "Loading")
											.on("click", Message.MoreAutomations())
											.children("Load more automations"),
								actionLink(h, createAutomation, navigate(createAutomation), "outline").children(
									"Create an on-demand automation",
								),
								events.length === 0
									? null
									: Field(h, { id: "incoming-event", label: "Event" }, (attrs) => [
											Select(h)
												.key(source)
												.attrs({ ...attrs, name: "event", required: "" })
												.children(
													events.map((event) =>
														h.option.key(event).attr("value", event).children(event),
													),
												),
										]),
								catalog?.requiresAccount === true
									? Field(
											h,
											{
												id: "incoming-source-account",
												label: "Source account ID",
												description: "Use the ID the vendor includes with the event.",
											},
											(attrs) => [
												Input(h).attrs({
													...attrs,
													name: "source_account",
													required: "",
													autocomplete: "off",
												}),
											],
										)
									: null,
								fieldConfigurations[source]?.map(([name, label]) =>
									Field(h, { id: `incoming-${name}`, label }, (attrs) => [
										Input(h)
											.key(name)
											.attrs({ ...attrs, name, required: "", autocomplete: "off" }),
									]),
								),
								createError === null ? null : Callout(h, "error", [createError]),
								Button(h, { type: "submit", size: "sm" }).children(
									creating ? "Creating…" : "Create endpoint",
								),
								source === "webhook" && catalogSource === undefined
									? Button(h, { type: "submit", size: "sm", variant: "outline" })
											.attrs({ name: "checkfu_verify_capture", value: "yes", formnovalidate: "" })
											.children("Test a captured request")
									: null,
							),
						createRecovery === null
							? null
							: Callout(h, "info", [
									h.p
										.attr("role", "alert")
										.children(
											"Endpoint creation outcome is unknown. Check the endpoint list before creating a replacement.",
										),
									createRecovery.id === null
										? null
										: h.p.children(`The reply identified endpoint ${createRecovery.id}.`),
									revealsSigningSecret(source, catalogSource, verification ?? undefined)
										? h.p.children(
												"Signing secrets are shown once. Create a replacement if you need a fresh secret.",
											)
										: h.p.children("The list shows saved endpoints and their setup controls."),
									h.div
										.attrs(sx(styles.actions))
										.children(
											Button(h, { type: "button", variant: "outline", size: "sm" })
												.on("click", Message.RefreshEndpoints())
												.children("Refresh endpoint list"),
											Button(h, { type: "button", variant: "outline", size: "sm" })
												.on("click", Message.AllowReplacement())
												.children("Allow replacement"),
										),
								]),
					),
				webhookSample === null
					? null
					: h.section.attrs(sx(styles.card, styles.stack)).children(
							CustomWebhookSample(h, {
								props: webhookSample,
								key: JSON.stringify(webhookSample),
							}),
							h.div.children(
								Button(h, { type: "button", variant: "outline" })
									.on("click", Message.CloseWebhookSample())
									.children("Close test"),
							),
						),
				reveal === null
					? null
					: h.section
							.attrs({
								"aria-labelledby": "incoming-endpoint-receipt",
								...sx(styles.card, styles.stack),
							})
							.children(
								h.h2
									.attrs({ id: "incoming-endpoint-receipt", tabindex: "-1", ...sx(ui.label) })
									.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
									.children(`${nameFor(reveal)} endpoint created`),
								InboundReceiptSteps(h, {
									props: {
										source: reveal.type,
										url: endpointHref(reveal, url),
										...(reveal.catalog_source === undefined
											? {}
											: { catalogSource: reveal.catalog_source }),
										...(reveal.verification_kind === undefined
											? {}
											: { verification: reveal.verification_kind }),
									},
								}),
								displayUrl(reveal, "created-endpoint-url"),
								url === undefined || !registrationEnabled(reveal.catalog_source ?? reveal.type)
									? null
									: RegisterEndpoint(h, {
											key: reveal.id,
											props: {
												id: reveal.id,
												source: reveal.catalog_source ?? reveal.type,
												receiver: endpointHref(reveal, url),
												signingSecretReady: revealedEndpoint?.needs_signing_secret === false,
												...(reveal.catalog_source === undefined ||
												reveal.source_account === undefined
													? {}
													: { account: reveal.source_account }),
												...(revealedEndpoint?.subscription === undefined
													? {}
													: { subscription: revealedEndpoint.subscription }),
												...(reveal.event === undefined ? {} : { event: reveal.event }),
											},
										}),

								(reveal.catalog_source === undefined && reveal.verification_kind === undefined) ||
									revealedEndpoint?.subscription !== undefined
									? null
									: Setup(h, {
											key: reveal.id,
											props: {
												id: reveal.id,
												provider: "webhook",
												catalogName: nameFor(reveal),
												...(reveal.catalog_source === undefined
													? {}
													: { catalogSource: reveal.catalog_source }),
												...(reveal.verification_kind === undefined
													? {}
													: { verification: reveal.verification_kind }),
												needsSecret: revealedEndpoint?.needs_signing_secret !== false,
											},
										}),
								reveal.secret === null
									? null
									: copyField(
											{
												id: "created-endpoint-secret",
												label: "Signing secret",
												description: "Copy this value to the sender before closing.",
											},
											reveal.secret,
											"Copy signing secret",
										),
								Button(h, { size: "sm", variant: "outline" })
									.on("click", Message.Clear())
									.children("Done"),
								routeLink(h, automationHref(reveal), navigate(automationHref(reveal)))
									.attrs(sx(ui.link))
									.children("View automation runs"),
							),
				errorOf(h.queries.api) === undefined
					? null
					: Callout(h, "error", [
							"Use your public Checkfu API URL with the endpoint path shown here.",
						]),
				h.section.attrs({ "aria-label": "Incoming endpoints", ...sx(styles.stack) }).children(
					h.div.attrs(sx(styles.row)).children(
						h.h2
							.ref(EndpointInventory)
							.attrs({ tabindex: "-1", ...sx(ui.label) })
							.children("Incoming endpoints"),
						automation === ""
							? null
							: Button(h, { size: "sm", variant: scoped ? "default" : "outline" })
									.attr("aria-pressed", scoped ? "true" : "false")
									.on("click", Message.ToggleEndpointScope())
									.children("This automation only"),
					),
					scoped
						? h.p.attrs(sx(ui.hint)).children(
								"For ",
								routeLink(h, destinationHref, navigate(destinationHref))
									.attrs(sx(ui.underlined))
									.children(destination?.name ?? automation),
							)
						: null,
					error === undefined
						? null
						: Callout(h, "error", [
								"Could not load incoming endpoints. ",
								Button(h, { variant: "outline", size: "sm" })
									.on("click", Message.Retry())
									.children("Try again"),
							]),
					page === undefined && error === undefined
						? PendingBlock(h, "Loading endpoints", 3)
						: null,
					error === undefined && endpoints?.length === 0 && page?.more._tag === "End"
						? h.p
								.attr("role", "status")
								.attrs(sx(ui.hint))
								.children(
									scoped ? "No incoming endpoints for this automation." : "No incoming endpoints.",
								)
						: null,
					revokeError === null ? null : Callout(h, "error", [revokeError]),
					endpoints?.map((binding) => {
						const provider = setupProvider(binding)
						const archived = binding.automation_status === "archived"
						return h.div
							.key(binding.id)
							.attrs({ id: binding.id, ...sx(styles.card, styles.stack) })
							.children(
								h.div.attrs(sx(styles.row)).children(
									h.div.attrs(sx(ui.body)).children(
										h.strong.children(nameFor(binding)),
										binding.event === undefined ? "" : ` · ${binding.event}`,
										" · ",
										routeLink(h, automationHref(binding), navigate(automationHref(binding)))
											.attrs(sx(ui.underlined))
											.children(
												destinations.find(({ id }) => id === binding.automation_id)?.name ??
													binding.automation_id,
											),
									),
									Button(h, { variant: "outline", size: "sm" })
										.ref(RevokeTrigger.at(binding.id))
										.disabled(revoking || revokeTarget === binding.id)
										.on("click", Message.RequestedRevoke({ id: binding.id }))
										.children("Revoke"),
								),
								archived
									? h.p
											.attrs(sx(ui.hint))
											.children(
												"Inactive · Automation archived. This endpoint no longer starts runs.",
											)
									: binding.automation_status === "paused"
										? h.p
												.attrs(sx(ui.hint))
												.children("Automation paused · Resume it to accept deliveries.")
										: null,
								archived ? null : displayUrl(binding, `${binding.id}-endpoint-url`),
								binding.source_account === undefined
									? null
									: h.p
											.attrs(sx(ui.codeSmall, ui.breakAnywhere, ui.muted))
											.children(binding.source_account),
								archived ||
									url === undefined ||
									!registrationEnabled(binding.catalog_source ?? binding.type) ||
									reveal?.id === binding.id
									? null
									: RegisterEndpoint(h, {
											key: binding.id,
											props: {
												id: binding.id,
												source: binding.catalog_source ?? binding.type,
												receiver: endpointHref(binding, url),
												signingSecretReady: binding.needs_signing_secret === false,
												...(binding.catalog_source === undefined ||
												binding.source_account === undefined
													? {}
													: { account: binding.source_account }),
												...(binding.event === undefined ? {} : { event: binding.event }),
												...(binding.subscription === undefined
													? {}
													: { subscription: binding.subscription }),
											},
										}),
								!archived &&
									provider !== undefined &&
									binding.subscription === undefined &&
									((binding.catalog_source === undefined &&
										binding.verification_kind === undefined) ||
										reveal?.id !== binding.id)
									? Setup(h, {
											key: binding.id,
											props: {
												id: binding.id,
												provider,
												...(binding.catalog_source === undefined &&
												binding.verification_kind === undefined
													? {}
													: { catalogName: nameFor(binding) }),
												...(binding.catalog_source === undefined
													? {}
													: { catalogSource: binding.catalog_source }),
												needsSecret: binding.needs_signing_secret === true,
												...(binding.verification_kind === undefined
													? {}
													: { verification: binding.verification_kind }),
											},
										})
									: null,
								revokeTarget === binding.id
									? ConfirmAction(h, {
											id: `revoke-${binding.id}`,
											label: revoking ? "Revoking…" : "Revoke endpoint",
											description: "Revoke this endpoint? It will stop accepting deliveries.",
											pending: revoking,
											confirm: Message.Revoke(),
											cancel: Message.CancelRevoke(),
										})
									: null,
							)
					}),
					page?.more._tag === "Failed" ? Callout(h, "error", [page.more.error.message]) : null,
					page === undefined || page.more._tag === "End"
						? null
						: Button(h, { size: "sm", variant: "outline" })
								.disabled(page.more._tag === "Loading")
								.on("click", Message.More())
								.children(
									page.more._tag === "Failed" ? "Retry loading endpoints" : "More endpoints",
								),
				),
			)
		},
	})
	.pipe(
		Component.provide([
			ListIncomingEndpoints.layer,
			ReloadIncomingEndpoints.layer,
			ReadCatalogWebhook.layer,
			ReadEndpointUrl.layer,
			EndpointAutomationChoices.layer,
			ReloadEndpointAutomationChoices.layer,
			Create.layer,
			Revoke.layer,
		]),
	)
