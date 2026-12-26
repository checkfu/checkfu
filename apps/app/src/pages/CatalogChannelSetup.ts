import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import {
	inboundChannelsCreate,
	inboundChannelsRetrieve,
	inboundChannelsRevoke,
} from "@checkfu/sdk/fetch"
import {
	channelResourceSubscriptionDestinations,
	channelResourceSubscriptionSetup,
	formMessageSetup,
	formMessageSetupDestinations,
} from "@checkfu/integrations/channel-messages"
import { forms } from "@checkfu/integrations/validate"
import { catalogByKind } from "@checkfu/integrations/catalog"
import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { CopyButton } from "@checkfu/ui/clipboard"
import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { Command, Component, Query, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import { attemptKey, wasRefused } from "../channel-vault.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { ReadEndpointUrl } from "../effect-ui/InboundData.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListVaultCredentials } from "../effect-ui/VaultData.ts"
import type { Credential } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { GuidedIntegrationField } from "./GuidedIntegrationField.ts"

const styles = stylex.create({
	page: { display: "grid", gap: space.lg, maxWidth: "42rem" },
	fields: {
		display: "grid",
		gap: space.md,
		margin: 0,
		padding: space.lg,
		minWidth: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
	},
	row: { display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
	callback: { overflowWrap: "anywhere" },
})

const PublicFields = Schema.Struct({
	account: Schema.String,
	recipient: Schema.String,
	sender: Schema.String,
	agent: Schema.String,
	environment: Schema.String,
	vault: Schema.String,
	credential: Schema.String,
})
const FieldName = Schema.Literals([
	"tenant",
	"account",
	"recipient",
	"sender",
	"agent",
	"environment",
	"vault",
	"credential",
])
const PageName = Schema.Literals(["agents", "environments", "vaults", "credentials"])
const ResourceState = Schema.Literals(["pending", "registered", "uncertain"])
const ResourceInputs = Schema.Record(Schema.String, Schema.String)
const Resource = Schema.Struct({ tenant: Schema.String, inputs: ResourceInputs })
const CustomVerifier = Schema.Literals(["standard_webhooks", "hmac_header"])
const customChannelFields = forms.channel.fields.filter(
	({ id }) => !["kind", "verifier", "thread", "reply_thread"].includes(id),
)
const customVerifiers =
	forms.channel.fields
		.find(({ id }) => id === "verifier")
		?.options?.filter(({ value }) =>
			CustomVerifier.literals.some((supported) => value === supported),
		) ?? []
const customVerifierFields = (verifier: typeof CustomVerifier.Type) =>
	forms.channel.verifiers[verifier].fields.filter(
		({ id }) => !["id", "name", "domain", "event_path"].includes(id),
	)
const Binding = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("custom"), id: Schema.String, path: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("form"), id: Schema.String, receiver: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("resource"), id: Schema.String, state: ResourceState }),
])
const SetupFields = Schema.Struct({
	...PublicFields.fields,
	tenant: Schema.String,
	resourceInputs: ResourceInputs,
})
const InputPayload = Schema.Struct({
	...PublicFields.fields,
	source: Schema.String,
	resource: Schema.optionalKey(Resource),
	options: Schema.optionalKey(ResourceInputs),
	replySecret: Schema.Redacted(Schema.String),
	token: Schema.Redacted(Schema.String),
})
const Message = UiSchema.TaggedEnum({
	Edited: { field: FieldName, value: Schema.String },
	ResourceEdited: { field: Schema.String, value: Schema.String },
	More: { page: PageName },
	SelectedVerifier: { value: CustomVerifier },
	ReplyUrlEdited: { value: Schema.String },
	Submit: {
		token: Schema.Redacted(Schema.String),
		replySecret: Schema.Redacted(Schema.String),
		options: ResourceInputs,
	},
	Created: { id: Schema.String },
	ConfirmRevoke: {},
	CancelRevoke: {},
	Revoke: {},
	Revoked: {},
	Failed: { error: Schema.String },
	Unsure: { error: Schema.String },
	Navigate: { href: Schema.String },
})
type Message = typeof Message.Type

const isChannelId = (id: string) => /^inc_[0-9a-f]{24}$/u.test(id)
const channelBinding = (
	source: string,
	input: {
		readonly type: string
		readonly id: string
		readonly path: string
		readonly recipient?: string
		readonly receiver_url?: string
		readonly resource_state?: typeof ResourceState.Type
	},
) => {
	if (
		!isChannelId(input.id) ||
		input.path !== `/v1/incoming/${input.id}` ||
		input.type !== source
	) {
		throw new Error("Checkfu could not confirm the channel.")
	}
	if (source === "custom") {
		return { kind: "custom", id: input.id, path: input.path } as const
	}
	if (input.resource_state !== undefined && channelResourceSubscriptionSetup(source) !== null) {
		return { kind: "resource", id: input.id, state: input.resource_state } as const
	}
	const receiver =
		input.receiver_url === undefined ? null : parsePublicHttpsWebhookUrl(input.receiver_url)
	if (
		receiver === null ||
		new URL(receiver).pathname !== input.path ||
		new URL(receiver).search !== "" ||
		input.recipient === undefined
	) {
		throw new Error("Checkfu could not confirm the channel callback.")
	}
	return { kind: "form", id: input.id, receiver } as const
}

class ReadChannel extends Query.Service<ReadChannel>()("dashboard/ReadCatalogChannel", {
	args: { source: Schema.String, id: Schema.String },
	success: Binding,
	error: CollectionError,
	staleTime: 0,
	refetchInterval: (result) => {
		const binding = valueOf(result)
		return binding?.kind === "resource" && binding.state === "pending" ? "3 seconds" : undefined
	},
}) {
	static readonly layer = this.toLayer(({ source, id }) =>
		Effect.tryPromise({
			try: async (signal) =>
				channelBinding(
					source,
					await apiRequest(inboundChannelsRetrieve, { path: { channel_id: id }, signal }),
				),
			catch: collectionError,
		}),
	)
}

class CreateChannel extends Command.Service<CreateChannel>()("dashboard/CreateCatalogChannel", {
	args: { ...InputPayload.fields, attempt: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer((input) =>
		Effect.promise(async (signal) => {
			const secret = Redacted.value(input.token)
			const replySecret = Redacted.value(input.replySecret)
			try {
				const saved = await apiRequest(inboundChannelsCreate, {
					body: {
						type: input.source,
						agent_id: input.agent,
						environment_id: input.environment,
						credential: { vault_id: input.vault, credential_id: input.credential },
						...(input.options !== undefined
							? {
									identity_id: input.account,
									senders: { type: "listed", ids: [input.sender] },
									signing_secret: secret,
									options: input.options,
									...(replySecret === "" ? {} : { reply_signing_secret: replySecret }),
								}
							: input.resource === undefined
								? {
										identity_id: input.account,
										recipient: input.recipient,
										senders: { type: "listed", ids: [input.sender] },
										signing_secret: secret,
									}
								: { resource_subscription: input.resource }),
					},
					idempotencyKey: await attemptKey(input.attempt, {
						...input,
						token: secret,
						replySecret,
					}),
					signal,
				})
				return Message.Created({ id: channelBinding(input.source, saved).id })
			} catch (error) {
				const message = [secret, replySecret]
					.filter((value) => value !== "")
					.reduce((text, value) => text.replaceAll(value, "[redacted]"), errorMessage(error))
				return wasRefused(error)
					? Message.Failed({ error: message })
					: Message.Unsure({
							error: `${message} The channel may have been created. Try again with the same values: that never creates a second one.`,
						})
			}
		}),
	)
}

class RevokeChannel extends Command.Service<RevokeChannel>()("dashboard/RevokeCatalogChannel", {
	args: { source: Schema.String, id: Schema.String },
	success: Message,
	invalidates: (args) => [ReadChannel.entry(args)],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(inboundChannelsRevoke, { path: { channel_id: id }, signal })
				return Message.Revoked()
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

const patchBinding = (id: string | undefined) =>
	Router.patchSearch(
		DashboardRoute,
		{ _tag: "Integrations", params: {}, search: { view: "catalog" } },
		{ channel_id: id },
	).pipe(Command.asNoop)

const registrationStates = {
	pending: "Registration pending",
	registered: "Channel registered",
	uncertain: "Registration could not be confirmed",
} satisfies Record<typeof ResourceState.Type, string>

const resourceRegistration = (source: string, model: typeof SetupFields.Type) => {
	const setup = channelResourceSubscriptionSetup(source)
	const tenant = model.tenant.trim()
	if (setup === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(tenant)) {
		return null
	}
	return {
		tenant,
		inputs: Object.fromEntries(
			setup.fields.map(({ id }) => [id, model.resourceInputs[id]?.trim() ?? ""]),
		),
	}
}

const destinations = (
	source: string,
	model: typeof SetupFields.Type & { readonly replyUrl: string },
) => {
	if (source === "custom") {
		const url = parsePublicHttpsWebhookUrl(model.replyUrl.trim())
		return url === null ? null : [url]
	}
	if (channelResourceSubscriptionSetup(source) !== null) {
		const resource = resourceRegistration(source, model)
		const targets =
			resource === null ? null : channelResourceSubscriptionDestinations(source, resource.inputs)
		return targets === null ? null : [...targets.exact, ...targets.prefixes]
	}
	const form = formMessageSetupDestinations(
		source,
		{ account: model.account.trim(), recipient: model.recipient.trim() },
		model.sender.trim(),
	)
	return form === null ? null : [form.installation, form.lookupPrefix, form.reply]
}

const matchingCredential = (
	credential: Credential,
	targets: ReadonlyArray<string>,
	source: string,
) =>
	credential.custody === "held" &&
	credential.archived_at === null &&
	credential.environmentVariable === undefined &&
	(source === "custom" || credential.auth.scope.match === "prefix") &&
	targets.every((url) => matchesBinding(credential.auth.scope, url))

const options = (
	rows: ReadonlyArray<{
		readonly id: string
		readonly name: string
		readonly archived: boolean
	}> = [],
) => rows.flatMap(({ id, name, archived }) => (archived ? [] : [[id, name] as const]))

const RevokeTrigger = Html.ref("CatalogChannelSetup.revokeTrigger", "button")

export const CatalogChannelSetup = Html.component({
	name: "CatalogChannelSetup",
	props: Schema.Struct({
		source: Schema.String,
		back: Schema.String,
		binding: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		...SetupFields.fields,
		verifier: CustomVerifier,
		replyUrl: Schema.String,
		busy: Schema.Boolean,
		/** Kept while it is not known whether the last try created the channel. */
		attempt: Schema.NullOr(Schema.String),
		confirm: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		agents: {
			query: ListWorkspaceItems,
			args: ({ props }) => (props.binding === undefined ? { kind: "agents" as const } : undefined),
		},
		environments: {
			query: ListWorkspaceItems,
			args: ({ props }) =>
				props.binding === undefined ? { kind: "environments" as const } : undefined,
		},
		vaults: {
			query: ListWorkspaceItems,
			args: ({ props }) => (props.binding === undefined ? { kind: "vaults" as const } : undefined),
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ props, model }) =>
				props.binding === undefined && model.vault !== "" ? { vaultId: model.vault } : undefined,
			dropPrevious: true,
		},
		api: {
			query: ReadEndpointUrl,
			args: ({ props }) =>
				props.source === "custom" && props.binding !== undefined ? {} : undefined,
		},
		binding: {
			query: ReadChannel,
			args: ({ props }) =>
				props.binding !== undefined && isChannelId(props.binding)
					? { id: props.binding, source: props.source }
					: undefined,
		},
	},
})
	.make({
		init: () => ({
			account: "",
			verifier: "standard_webhooks",
			replyUrl: "",
			tenant: "",
			resourceInputs: {},
			recipient: "",
			sender: "",
			agent: "",
			environment: "",
			vault: "",
			credential: "",
			busy: false,
			attempt: null,
			confirm: false,
			error: null,
		}),
		update: {
			Edited: ($, { field, value }) =>
				$.evolve({
					[field]: value,
					error: null,
					...(field === "vault" ||
					field === "account" ||
					field === "recipient" ||
					field === "sender" ||
					field === "tenant"
						? { credential: "" }
						: {}),
				}),
			ResourceEdited: ($, { field, value }) =>
				$.evolve({
					resourceInputs: { ...$.model.resourceInputs, [field]: value },
					credential: "",
					error: null,
				}),
			More: ($, { page }) => $.loadMore(page),
			SelectedVerifier: ($, { value }) => $.evolve({ verifier: value, error: null }),
			ReplyUrlEdited: ($, { value }) => $.evolve({ replyUrl: value, credential: "", error: null }),
			Submit: ($, { token, replySecret, options }) => {
				const { model, props } = $
				const targets = destinations(props.source, model)
				const resource = resourceRegistration(props.source, model)
				const selected = valueOf($.queries.credentials)?.items.find(
					({ id }) => id === model.credential,
				)
				if (
					model.busy ||
					props.binding !== undefined ||
					targets === null ||
					selected === undefined ||
					!matchingCredential(selected, targets, props.source) ||
					model.agent === "" ||
					model.environment === "" ||
					(resource === null && Redacted.value(token).trim() === "")
				) {
					return model
				}
				const attempt = model.attempt ?? newIdempotencyKey()
				return $.evolve({ busy: true, attempt, error: null }).run(
					CreateChannel.make({
						attempt,
						source: props.source,
						token,
						replySecret,
						...(props.source === "custom"
							? { options: { ...options, verifier: model.verifier, kind: "direct" } }
							: {}),
						...(resource === null ? {} : { resource }),
						account: model.account.trim(),
						recipient: model.recipient.trim(),
						sender: model.sender.trim(),
						agent: model.agent,
						environment: model.environment,
						vault: model.vault,
						credential: model.credential,
					}),
				)
			},
			Created: ($, { id }) => $.run(patchBinding(id)),
			ConfirmRevoke: ($) => $.evolve({ confirm: true }),
			CancelRevoke: ($) =>
				$.evolve({ confirm: false }).run(HtmlCommand.focus(RevokeTrigger, () => Component.noop)),
			Revoke: ($) =>
				$.props.binding === undefined || $.model.busy || !$.model.confirm
					? $.model
					: $.evolve({ busy: true, error: null }).run(
							RevokeChannel.make({ source: $.props.source, id: $.props.binding }),
						),
			Revoked: ($) => $.run(patchBinding(undefined)),
			Failed: ($, { error }) => $.evolve({ busy: false, attempt: null, error }),
			Unsure: ($, { error }) => $.evolve({ busy: false, error }),
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		},
		view: (h, model) => {
			const { source, back, binding } = h.props
			const setup = formMessageSetup(source)
			const resourceSetup = channelResourceSubscriptionSetup(source)
			const catalog = catalogByKind.channel.find(({ id }) => id === source)
			const custom = source === "custom"
			const breadcrumb = [
				routeLink(h, back, Message.Navigate({ href: back })).children("Integration catalog"),
			]
			if (!custom && ((setup === null && resourceSetup === null) || catalog === undefined)) {
				return h.section.children(PageHeader(h, { title: "Channel setup unavailable", breadcrumb }))
			}
			const header = PageHeader(h, {
				title: custom ? "Custom channel" : `${catalog?.name} channel`,
				breadcrumb,
			})
			if (binding !== undefined) {
				const active = valueOf(h.queries.binding)
				const failure =
					model.error ?? errorOf(h.queries.binding)?.message ?? errorOf(h.queries.api)?.message
				const api = valueOf(h.queries.api)
				const callback =
					active?.kind === "form"
						? active.receiver
						: active?.kind === "custom"
							? api === undefined
								? active.path
								: new URL(active.path, api).href
							: undefined
				return h.section.attrs(sx(styles.page)).children(
					header,
					failure === undefined ? null : Callout(h, "error", [failure]),
					active === undefined
						? h.p
								.attr("role", "status")
								.children(
									isChannelId(binding) && h.queries.binding.waiting
										? "Checking channel…"
										: "Channel unavailable.",
								)
						: h.div.attrs(sx(styles.fields)).children(
								active.kind === "resource"
									? h.p.attr("role", "status").children(registrationStates[active.state])
									: [
											h.h2.attrs(sx(ui.label)).children("Callback URL"),
											h.p
												.attrs(sx(ui.hint))
												.children(
													active.kind === "custom"
														? "Send signed JSON messages to this callback."
														: "Set this exact URL as the provider’s incoming message webhook. Use form POSTs.",
												),
											h.code.attrs(sx(styles.callback)).children(callback),
										],
								h.div.attrs(sx(styles.row)).children(
									callback !== undefined
										? CopyButton(h, {
												props: { value: callback, label: "Copy callback URL" },
											})
										: null,
									Button(h, { type: "button", variant: "outline" })
										.ref(RevokeTrigger)
										.disabled(model.busy || model.confirm)
										.on("click", Message.ConfirmRevoke())
										.children("Revoke"),
								),
								model.confirm
									? ConfirmAction(h, {
											id: "channel-setup-revoke",
											label: model.busy ? "Revoking…" : "Revoke channel",
											description: "Revoke this channel? The Agent stops answering on it.",
											pending: model.busy,
											confirm: Message.Revoke(),
											cancel: Message.CancelRevoke(),
										})
									: null,
							),
				)
			}
			const { agents, environments, vaults, credentials } = h.queries
			const targets = destinations(source, model)
			const configuredFields = custom
				? [...customChannelFields, ...customVerifierFields(model.verifier)]
				: []
			const eligible =
				targets === null
					? []
					: (valueOf(credentials)?.items ?? []).filter((row) =>
							matchingCredential(row, targets, source),
						)
			const select = (
				field: typeof FieldName.Type,
				label: string,
				rows: ReadonlyArray<readonly [string, string]>,
			) =>
				Field(h, { id: `form-channel-${field}`, label }, (attrs) => [
					Select(h)
						.attrs({ ...attrs, required: "" })
						.value(model[field])
						.on("change", ({ value }) => Message.Edited({ field, value }))
						.children(
							h.option.attr("value", "").children(`Choose ${label.toLowerCase()}`),
							rows.map(([id, name]) => h.option.key(id).attr("value", id).children(name)),
						),
				])
			const more = (page: typeof PageName.Type, label: string) => {
				const result = page === "credentials" ? valueOf(credentials) : valueOf(h.queries[page])
				return result === undefined || result.more._tag === "End"
					? null
					: Button(h, { type: "button", variant: "outline", size: "sm" })
							.disabled(result.more._tag === "Loading")
							.on("click", Message.More({ page }))
							.children(`Load more ${label}`)
			}
			const error =
				model.error ??
				errorOf(agents)?.message ??
				errorOf(environments)?.message ??
				errorOf(vaults)?.message ??
				errorOf(credentials)?.message
			const customFields = !custom
				? null
				: [
						...(
							[
								["account", "Allowed account ID"],
								["sender", "Allowed sender ID"],
							] as const
						).map(([field, label]) =>
							Field(h, { id: `custom-binding-${field}`, label }, (attrs) => [
								Input(h)
									.attrs({ ...attrs, required: "" })
									.value(model[field])
									.on("input", ({ value }) => Message.Edited({ field, value })),
							]).key(field),
						),
						Field(h, { id: "custom-channel-verifier", label: "Incoming verification" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value(model.verifier)
								.on("change", ({ value }) =>
									Message.SelectedVerifier({
										value: value === "hmac_header" ? value : "standard_webhooks",
									}),
								)
								.children(
									customVerifiers.map(({ value, label }) =>
										h.option.key(value).attr("value", value).children(label),
									),
								),
						]),
						...configuredFields.map((field) =>
							field.id === "reply_url"
								? Field(h, { id: "custom-channel-reply_url", label: field.label }, (attrs) => [
										Input(h)
											.attrs({ ...attrs, name: field.id, required: "", type: "url" })
											.value(model.replyUrl)
											.on("input", ({ value }) => Message.ReplyUrlEdited({ value })),
									]).key(field.id)
								: GuidedIntegrationField(h, field, {
										id: `custom-channel-${field.id}`,
										name: field.id,
										required: field.required === true || field.id === "account",
									}),
						),
						Field(h, { id: "custom-channel-secret", label: "Incoming signing secret" }, (attrs) => [
							Input(h).attrs({
								...attrs,
								name: "signing_secret",
								type: "password",
								required: "",
								autocomplete: "off",
							}),
						]),
						model.verifier === "standard_webhooks"
							? Field(
									h,
									{
										id: "custom-channel-reply-secret",
										label: "Reply signing secret (optional)",
									},
									(attrs) => [
										Input(h).attrs({
											...attrs,
											name: "reply_signing_secret",
											type: "password",
											autocomplete: "off",
										}),
									],
								)
							: null,
					]
			return h.section.attrs(sx(styles.page)).children(
				header,
				h.form
					.attrs(sx(styles.page))
					.on("submit", ({ fields }) =>
						Message.Submit({
							token: Redacted.make(fields.signing_secret ?? ""),
							replySecret: Redacted.make(fields.reply_signing_secret ?? ""),
							options: custom
								? Object.fromEntries(
										configuredFields.flatMap(({ id }) => {
											const value = fields[id]
											return value ? [[id, value]] : []
										}),
									)
								: {},
						}),
					)
					.children(
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(model.busy)
							.children(
								h.legend.attrs(sx(ui.label)).children("Conversation"),
								custom
									? customFields
									: resourceSetup === null
										? setup === null
											? null
											: [
													...(
														[
															["account", setup.accountLabel],
															["recipient", "Receiving number"],
															["sender", "Allowed sender number"],
														] as const
													).map(([field, label]) =>
														Field(h, { id: `form-channel-${field}`, label }, (attrs) => [
															Input(h)
																.attrs({
																	...attrs,
																	required: "",
																	...(field === "account"
																		? {}
																		: { type: "tel", placeholder: "+12025550123" }),
																})
																.value(model[field])
																.on("input", ({ value }) => Message.Edited({ field, value })),
														]).key(field),
													),
													Field(
														h,
														{
															id: "form-channel-secret",
															label: setup.secretLabel,
															description: "Verifies form callbacks from the provider.",
														},
														(attrs) => [
															Input(h).attrs({
																...attrs,
																type: "password",
																name: "signing_secret",
																autocomplete: "off",
																required: "",
																spellcheck: "false",
															}),
														],
													),
												]
										: [
												Field(
													h,
													{ id: "form-channel-tenant", label: resourceSetup.tenantLabel },
													(attrs) => [
														Input(h)
															.attrs({ ...attrs, required: "" })
															.value(model.tenant)
															.on("input", ({ value }) =>
																Message.Edited({ field: "tenant", value }),
															),
													],
												),
												...resourceSetup.fields.map(({ id, label }) =>
													Field(h, { id: `form-channel-resource-${id}`, label }, (attrs) => [
														Input(h)
															.attrs({ ...attrs, required: "" })
															.value(model.resourceInputs[id] ?? "")
															.on("input", ({ value }) =>
																Message.ResourceEdited({ field: id, value }),
															),
													]).key(id),
												),
											],
							),
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(model.busy)
							.children(
								h.legend.attrs(sx(ui.label)).children("Agent and credential"),
								select("agent", "Agent", options(valueOf(agents)?.items)),
								more("agents", "agents"),
								select("environment", "Environment", options(valueOf(environments)?.items)),
								more("environments", "environments"),
								select("vault", "Vault", options(valueOf(vaults)?.items)),
								more("vaults", "Vaults"),
								select(
									"credential",
									"Credential",
									eligible.map(({ id, display_name }) => [id, display_name ?? id]),
								),
								more("credentials", "credentials"),
								model.vault !== "" &&
									targets !== null &&
									valueOf(credentials) !== undefined &&
									eligible.length === 0
									? h.p
											.attrs(sx(ui.hint))
											.children(
												resourceSetup === null
													? custom
														? "Choose a Vault credential scoped to the HTTPS reply endpoint."
														: "Choose a Vault credential scoped to the account’s number and message API endpoints."
													: "Choose a Vault credential scoped to identity, subscriptions, and messages in this channel.",
											)
									: null,
							),
						error === undefined ? null : Callout(h, "error", [error]),
						h.div.children(
							Button(h, { type: "submit" })
								.disabled(
									model.busy ||
										model.agent === "" ||
										model.environment === "" ||
										!eligible.some(({ id }) => id === model.credential),
								)
								.children(model.busy ? "Creating…" : "Create channel"),
						),
					),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ListVaultCredentials.layer,
			ReadEndpointUrl.layer,
			ReadChannel.layer,
			CreateChannel.layer,
			RevokeChannel.layer,
		]),
	)
