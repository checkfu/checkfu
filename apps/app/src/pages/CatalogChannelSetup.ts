import {
	channelResourceSubscriptionDestinations,
	channelResourceSubscriptionSetup,
	formMessageSetup,
	formMessageSetupDestinations,
} from "@checkfu/integrations/channel-messages"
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
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage } from "../api.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListVaultCredentials } from "../effect-ui/VaultData.ts"
import type { Credential } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"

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
const Binding = Schema.Union([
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
	token: Schema.Redacted(Schema.String),
})
const Message = UiSchema.TaggedEnum({
	Edited: { field: FieldName, value: Schema.String },
	ResourceEdited: { field: Schema.String, value: Schema.String },
	More: { page: PageName },
	Submit: { token: Schema.Redacted(Schema.String) },
	Created: { id: Schema.String },
	ConfirmRevoke: {},
	CancelRevoke: {},
	Revoke: {},
	Revoked: {},
	Failed: { error: Schema.String },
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
					await apiRequest("inboundChannels.retrieve", { path: { channel_id: id }, signal }),
				),
			catch: collectionError,
		}),
	)
}

class CreateChannel extends Command.Service<CreateChannel>()("dashboard/CreateCatalogChannel", {
	args: InputPayload.fields,
	success: Message,
}) {
	static readonly layer = this.toLayer((input) =>
		Effect.promise(async (signal) => {
			const secret = Redacted.value(input.token)
			try {
				const saved = await apiRequest("inboundChannels.create", {
					body: {
						type: input.source,
						agent_id: input.agent,
						environment_id: input.environment,
						credential: { vault_id: input.vault, credential_id: input.credential },
						...(input.resource === undefined
							? {
									identity_id: input.account,
									recipient: input.recipient,
									space: input.sender,
									signing_secret: secret,
								}
							: { space: input.resource.tenant, resource_subscription: input.resource }),
					},
					signal,
				})
				return Message.Created({ id: channelBinding(input.source, saved).id })
			} catch (error) {
				return Message.Failed({
					error:
						secret === ""
							? errorMessage(error)
							: errorMessage(error).replaceAll(secret, "[redacted]"),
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
				await apiRequest("inboundChannels.revoke", { path: { channel_id: id }, signal })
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

const destinations = (source: string, model: typeof SetupFields.Type) => {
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

const matchingCredential = (credential: Credential, targets: ReadonlyArray<string>) =>
	credential.custody === "held" &&
	credential.archived_at === null &&
	credential.environmentVariable === undefined &&
	credential.auth.scope.match === "prefix" &&
	targets.every((url) => matchesBinding(credential.auth.scope, url))

const options = (
	rows: ReadonlyArray<{
		readonly id: string
		readonly name: string
		readonly archived: boolean
	}> = [],
) => rows.flatMap(({ id, name, archived }) => (archived ? [] : [[id, name] as const]))

export const CatalogChannelSetup = Html.component({
	name: "CatalogChannelSetup",
	props: Schema.Struct({
		source: Schema.String,
		back: Schema.String,
		binding: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		...SetupFields.fields,
		busy: Schema.Boolean,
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
			tenant: "",
			resourceInputs: {},
			recipient: "",
			sender: "",
			agent: "",
			environment: "",
			vault: "",
			credential: "",
			busy: false,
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
			Submit: ($, { token }) => {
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
					!matchingCredential(selected, targets) ||
					model.agent === "" ||
					model.environment === "" ||
					(resource === null && Redacted.value(token).trim() === "")
				) {
					return model
				}
				return $.evolve({ busy: true, error: null }).run(
					CreateChannel.make({
						source: props.source,
						token,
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
			CancelRevoke: ($) => $.evolve({ confirm: false }),
			Revoke: ($) =>
				$.props.binding === undefined || $.model.busy || !$.model.confirm
					? $.model
					: $.evolve({ busy: true, error: null }).run(
							RevokeChannel.make({ source: $.props.source, id: $.props.binding }),
						),
			Revoked: ($) => $.run(patchBinding(undefined)),
			Failed: ($, { error }) => $.evolve({ busy: false, error }),
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		},
		view: (h, model) => {
			const { source, back, binding } = h.props
			const setup = formMessageSetup(source)
			const resourceSetup = channelResourceSubscriptionSetup(source)
			const catalog = catalogByKind.channel.find(({ id }) => id === source)
			const breadcrumb = [
				routeLink(h, back, Message.Navigate({ href: back })).children("Integration catalog"),
			]
			if ((setup === null && resourceSetup === null) || catalog === undefined) {
				return h.section.children(PageHeader(h, { title: "Channel setup unavailable", breadcrumb }))
			}
			const header = PageHeader(h, { title: `${catalog.name} channel`, breadcrumb })
			if (binding !== undefined) {
				const active = valueOf(h.queries.binding)
				const failure = model.error ?? errorOf(h.queries.binding)?.message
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
													"Set this exact URL as the provider’s incoming message webhook. Use form POSTs.",
												),
											h.code.attrs(sx(styles.callback)).children(active.receiver),
										],
								h.div.attrs(sx(styles.row)).children(
									active.kind === "form"
										? CopyButton(h, {
												props: { value: active.receiver, label: "Copy callback URL" },
											})
										: null,
									model.confirm
										? [
												Button(h, { type: "button", variant: "outline" })
													.disabled(model.busy)
													.on("click", Message.CancelRevoke())
													.children("Keep channel"),
												Button(h, { type: "button" })
													.disabled(model.busy)
													.on("click", Message.Revoke())
													.children(model.busy ? "Revoking…" : "Confirm revoke"),
											]
										: Button(h, { type: "button", variant: "outline" })
												.on("click", Message.ConfirmRevoke())
												.children("Revoke channel"),
								),
							),
				)
			}
			const { agents, environments, vaults, credentials } = h.queries
			const targets = destinations(source, model)
			const eligible =
				targets === null
					? []
					: (valueOf(credentials)?.items ?? []).filter((row) => matchingCredential(row, targets))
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
			return h.section.attrs(sx(styles.page)).children(
				header,
				h.form
					.attrs(sx(styles.page))
					.on("submit", ({ fields }) =>
						Message.Submit({ token: Redacted.make(fields.signing_secret ?? "") }),
					)
					.children(
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(model.busy)
							.children(
								h.legend.attrs(sx(ui.label)).children("Conversation"),
								resourceSetup === null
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
														.on("input", ({ value }) => Message.Edited({ field: "tenant", value })),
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
													? "Choose a Vault credential scoped to the account’s number and message API endpoints."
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
			ReadChannel.layer,
			CreateChannel.layer,
			RevokeChannel.layer,
		]),
	)
