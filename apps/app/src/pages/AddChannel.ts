import { inboundChannelsCreate, vaultsCatalogCredentialsCreate } from "@checkfu/sdk/fetch"
import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { Component, Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { agentChannelsPath } from "../agent-navigation.ts"
import { apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import {
	attemptKey,
	findOrCreateChannelVault,
	removeRefusedToken,
	removalWarning,
	RetryTokenRemoval,
	TokenPath,
	wasRefused,
} from "../channel-vault.ts"
import {
	CHANNEL_VAULT_NAME,
	channelForm,
	channelRank,
	ENVIRONMENT_FIELD,
	fillSteps,
	orderChannels,
	redact,
	refusalField,
	TOKEN_FIELD,
} from "../channel-setup.ts"
import type { ChannelEntry, ChannelField } from "../channel-setup.ts"
import { guidedChannel, guidedChannelPath } from "../guided-channels.ts"
import { GetChannelEntry, ListChannelEntries } from "../effect-ui/ChannelData.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import type { WorkspaceItem } from "../effect-ui/WorkspaceData.ts"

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
	group: { display: "grid", gap: space.sm },
	results: {
		listStyle: "none",
		margin: 0,
		padding: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
	},
	entry: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		flexWrap: "wrap",
		gap: space.sm,
		padding: space.md,
		borderBottom: { default: `1px solid ${color.border}`, ":last-child": "none" },
	},
	steps: { display: "grid", gap: space.xs, margin: 0, paddingInlineStart: space.xl },
	actions: { display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
})

const Chosen = Schema.Literals(["agent", "environment", "vault"])
const Page = Schema.Literals(["agents", "environments", "vaults"])
const Secrets = Schema.Record(Schema.String, Schema.Redacted(Schema.String))
const Values = Schema.Record(Schema.String, Schema.String)
const Refusal = Schema.Struct({ field: Schema.NullOr(Schema.String), message: Schema.String })
const UNSURE =
	"The channel may have been added. Try again with the same values: that never adds a second one."

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Edited: { field: Schema.String, value: Schema.String },
	Chose: { field: Chosen, value: Schema.String },
	More: { page: Page },
	Submit: { token: Schema.Redacted(Schema.String), secrets: Secrets },
	CreateApp: {},
	Existing: { value: Schema.Boolean },
	Created: { agent: Schema.String, id: Schema.String },
	RetryRemoval: {},
	RemovalChecked: { pending: Schema.NullOr(TokenPath) },
	Failed: {
		cleanup: Schema.optionalKey(Schema.NullOr(TokenPath)),
		...Refusal.fields,
		unsure: Schema.Boolean,
	},
})

const open = (rows: ReadonlyArray<WorkspaceItem> = []) =>
	rows.flatMap(({ id, name, archived }) => (archived ? [] : [[id, name] as const]))

/** The one row to choose from, when every page is loaded and only one is open. */
const onlyOpen = (
	result:
		| { readonly items: ReadonlyArray<WorkspaceItem>; readonly more: { readonly _tag: string } }
		| undefined,
) => {
	const rows = open(result?.items)
	return result?.more._tag === "End" && rows.length === 1 ? (rows[0]?.[0] ?? "") : ""
}

const channelVault = (rows: ReadonlyArray<WorkspaceItem> | undefined) =>
	rows?.find(({ name, archived }) => !archived && name === CHANNEL_VAULT_NAME)?.id

class CreateChannel extends Command.Service<CreateChannel>()("dashboard/CreateAgentChannel", {
	args: {
		attempt: Schema.String,
		source: Schema.String,
		credential: Schema.String,
		agent: Schema.String,
		environment: Schema.String,
		vault: Schema.String,
		token: Schema.Redacted(Schema.String),
		secrets: Secrets,
		inputs: Values,
		settings: Values,
		settingsInCreate: Schema.Boolean,
		fields: Schema.Array(Schema.String),
	},
	success: Message,
}) {
	static readonly layer = this.toLayer((input) =>
		Effect.promise(async (signal) => {
			const token = Redacted.value(input.token)
			const secrets = Object.fromEntries(
				Object.entries(input.secrets).map(([key, value]) => [key, Redacted.value(value)]),
			)
			const hidden = [token, ...Object.values(secrets)]
			const refused = (
				error: unknown,
				fallback: string | null,
				cleanup: typeof TokenPath.Type | null = null,
			) => {
				const message = redact(errorMessage(error), hidden)
				return Message.Failed({
					cleanup,
					field: refusalField(message, input.fields) ?? fallback,
					message,
					unsure: false,
				})
			}
			let vault = input.vault
			try {
				vault = vault === "" ? await findOrCreateChannelVault(signal) : vault
			} catch (error) {
				return refused(error, "vault")
			}
			const idempotencyKey = await attemptKey(input.attempt, {
				...input,
				vault,
				token,
				secrets,
			})
			let credential: string
			try {
				const stored = await apiRequest(vaultsCatalogCredentialsCreate, {
					path: { vault_id: vault },
					body: {
						service: input.source,
						credential: input.credential,
						token,
						...(Object.keys(input.settings).length === 0 ? {} : { settings: input.settings }),
					},
					idempotencyKey,
					signal,
				})
				credential = stored.id
			} catch (error) {
				return Message.Failed({
					field: TOKEN_FIELD,
					message: redact(errorMessage(error), hidden),
					unsure: !wasRefused(error),
				})
			}
			const named = (key: string) => {
				const value = input.inputs[key] ?? secrets[key]
				return value === undefined || value === "" ? {} : { [key]: value }
			}
			try {
				const channel = await apiRequest(inboundChannelsCreate, {
					body: {
						type: input.source,
						agent_id: input.agent,
						environment_id: input.environment,
						credential: { vault_id: vault, credential_id: credential },
						...named("application_id"),
						...named("identity_id"),
						...named("space"),
						...named("recipient"),
						...named("signing_secret"),
						...named("verification_token"),
						...(input.settingsInCreate ? { settings: input.settings } : {}),
					},
					idempotencyKey,
					signal,
				})
				return Message.Created({ agent: input.agent, id: channel.id })
			} catch (error) {
				return wasRefused(error)
					? refused(
							error,
							null,
							await removeRefusedToken({ vault_id: vault, credential_id: credential }),
						)
					: Message.Failed({
							field: null,
							message: `${redact(errorMessage(error), hidden)} ${UNSURE}`,
							unsure: true,
						})
			}
		}),
	)
}

/** Creates a channel without its credential; its page then makes the vendor's app and finishes it. */
class CreatePendingChannel extends Command.Service<CreatePendingChannel>()(
	"dashboard/CreatePendingChannel",
	{
		args: {
			attempt: Schema.String,
			source: Schema.String,
			agent: Schema.String,
			environment: Schema.String,
		},
		success: Message,
	},
) {
	static readonly layer = this.toLayer(({ attempt, source, agent, environment }) =>
		Effect.promise(async (signal) => {
			try {
				const channel = await apiRequest(inboundChannelsCreate, {
					body: { type: source, agent_id: agent, environment_id: environment },
					idempotencyKey: await attemptKey(attempt, { source, agent, environment }),
					signal,
				})
				return Message.Created({ agent, id: channel.id })
			} catch (error) {
				const message = errorMessage(error)
				return wasRefused(error)
					? Message.Failed({
							field: refusalField(message, [ENVIRONMENT_FIELD]),
							message,
							unsure: false,
						})
					: Message.Failed({ field: null, message: `${message} ${UNSURE}`, unsure: true })
			}
		}),
	)
}

export const AddChannel = Html.component({
	name: "AddChannel",
	props: Schema.Struct({
		back: Schema.String,
		backLabel: Schema.String,
		agent: Schema.optionalKey(Schema.String),
		source: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		values: Values,
		agent: Schema.String,
		environment: Schema.String,
		vault: Schema.NullOr(Schema.String),
		existing: Schema.Boolean,
		busy: Schema.Boolean,
		/** Kept while it is not known whether the last try added the channel. */
		attempt: Schema.NullOr(Schema.String),
		cleanup: Schema.NullOr(TokenPath),
		error: Schema.NullOr(Refusal),
	}),
	message: Message,
	restore: false,
	queries: {
		entries: {
			query: ListChannelEntries,
			args: ({ props }) => (props.source === undefined ? {} : undefined),
		},
		entry: {
			query: GetChannelEntry,
			args: ({ props }) =>
				props.source === undefined || guidedChannel(props.source)
					? undefined
					: { id: props.source },
		},
		agents: {
			query: ListWorkspaceItems,
			args: ({ props }) =>
				props.source !== undefined && props.agent === undefined
					? { kind: "agents" as const }
					: undefined,
		},
		environments: {
			query: ListWorkspaceItems,
			args: ({ props }) =>
				props.source === undefined ? undefined : { kind: "environments" as const },
		},
		vaults: {
			query: ListWorkspaceItems,
			args: ({ queries, model }) => {
				const entry = valueOf(queries.entry)
				// Creating the app first stores no token until the channel's page finishes it.
				return entry === undefined ||
					(entry.channel?.create_without_credential === true && !model.existing)
					? undefined
					: { kind: "vaults" as const }
			},
		},
	},
})
	.make({
		init: () => ({
			values: {},
			agent: "",
			environment: "",
			vault: null,
			existing: false,
			busy: false,
			attempt: null,
			cleanup: null,
			error: null,
		}),
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Edited: ($, { field, value }) =>
				$.evolve({ values: { ...$.model.values, [field]: value }, error: null }),
			Chose: ($, { field, value }) => $.evolve({ [field]: value, error: null }),
			More: ($, { page }) => $.loadMore(page),
			Submit: ($, { token, secrets }) => {
				const { model, props, queries } = $
				const entry = valueOf(queries.entry)
				const form = entry === undefined ? undefined : channelForm(entry)
				const agent = props.agent ?? (model.agent || onlyOpen(valueOf(queries.agents)))
				const environment = model.environment || onlyOpen(valueOf(queries.environments))
				if (
					model.busy ||
					model.cleanup !== null ||
					props.source === undefined ||
					form?._tag !== "Form" ||
					agent === "" ||
					environment === ""
				) {
					return model
				}
				if (Redacted.value(token).trim() === "") {
					return $.evolve({
						error: { field: TOKEN_FIELD, message: `Enter the ${form.tokenLabel}.` },
					})
				}
				const value = (field: ChannelField) => model.values[field.id]?.trim() ?? ""
				const plain = form.fields.filter(({ secret }) => !secret)
				const attempt = model.attempt ?? newIdempotencyKey()
				return $.evolve({ busy: true, attempt, error: null }).run(
					CreateChannel.make({
						attempt,
						source: props.source,
						credential: form.credential,
						agent,
						environment,
						vault: model.vault ?? channelVault(valueOf(queries.vaults)?.items) ?? "",
						token: Redacted.make(Redacted.value(token).trim()),
						secrets,
						inputs: Object.fromEntries(
							plain
								.filter(({ input }) => input !== "api_setting")
								.map((field) => [field.input, value(field)]),
						),
						settings: Object.fromEntries(
							plain
								.filter(({ input }) => input === "api_setting")
								.map((field) => [field.id.slice("setting:".length), value(field)]),
						),
						settingsInCreate: form.settingsInCreate,
						fields: [TOKEN_FIELD, ENVIRONMENT_FIELD, ...form.fields.map(({ id }) => id)],
					}),
				)
			},
			CreateApp: ($) => {
				const { model, props, queries } = $
				const agent = props.agent ?? (model.agent || onlyOpen(valueOf(queries.agents)))
				const environment = model.environment || onlyOpen(valueOf(queries.environments))
				if (
					model.busy ||
					model.cleanup !== null ||
					props.source === undefined ||
					agent === "" ||
					environment === ""
				) {
					return model
				}
				const attempt = model.attempt ?? newIdempotencyKey()
				return $.evolve({ busy: true, attempt, error: null }).run(
					CreatePendingChannel.make({ attempt, source: props.source, agent, environment }),
				)
			},
			Existing: ($, { value }) =>
				$.model.busy || $.model.cleanup !== null
					? $.model
					: $.evolve({ existing: value, error: null }),
			Created: ($, { agent, id }) =>
				$.run(Navigate.make({ href: agentChannelsPath(agent, { channel: id }) })),
			RetryRemoval: ($) =>
				$.model.cleanup === null || $.model.busy
					? $.model
					: $.evolve({ busy: true }).run(RetryTokenRemoval.make($.model.cleanup)),
			RemovalChecked: ($, { pending }) => $.evolve({ cleanup: pending, busy: false }),
			Failed: ($, { field, message, cleanup = null, unsure }) =>
				$.evolve({
					busy: false,
					attempt: unsure ? $.model.attempt : null,
					error: { field, message },
					cleanup,
				}),
		},
		view: (h, model) => {
			const { back, backLabel, agent, source } = h.props
			const breadcrumb = [routeLink(h, back, Message.Navigate({ href: back })).children(backLabel)]
			if (source === undefined) {
				return picker(
					h,
					PageHeader(h, {
						title: "Add channel",
						description: "Choose where people will talk to this agent.",
						breadcrumb,
					}),
					agent,
					valueOf(h.queries.entries),
					errorOf(h.queries.entries),
				)
			}
			if (guidedChannel(source)) {
				const href = guidedChannelPath(source)
				return h.section
					.attrs(sx(styles.page))
					.children(
						PageHeader(h, { title: "Add channel", breadcrumb }),
						Callout(h, "info", [
							"This channel has a guided setup of its own. ",
							routeLink(h, href, Message.Navigate({ href }))
								.attrs(sx(ui.underlined))
								.children("Open it in the Integration catalog"),
						]),
					)
			}
			const entry = valueOf(h.queries.entry)
			if (entry === undefined) {
				const failure = errorOf(h.queries.entry)
				return h.section
					.attrs(sx(styles.page))
					.children(
						PageHeader(h, { title: "Add channel", breadcrumb }),
						failure === undefined
							? h.p.attr("role", "status").children("Loading channel…")
							: Callout(h, "error", [
									failure.unavailable
										? `${source} is not a channel in the catalog.`
										: failure.message,
								]),
					)
			}
			const form = channelForm(entry)
			const header = PageHeader(h, {
				title: `Add ${entry.name} channel`,
				breadcrumb,
				...(form._tag === "Form"
					? {
							description: form.automatic
								? `Checkfu points ${entry.name} at the channel for you.`
								: `After you connect, this page lists what is left to do at ${entry.name}.`,
						}
					: {}),
			})
			if (form._tag === "Missing") {
				return h.section.attrs(sx(styles.page)).children(header, Callout(h, "info", [form.reason]))
			}
			const fieldError = (id: string) =>
				model.error?.field === id ? { error: model.error.message } : {}
			const general =
				model.error !== null && model.error.field === null
					? model.error.message
					: (errorOf(h.queries.environments)?.message ??
						errorOf(h.queries.vaults)?.message ??
						errorOf(h.queries.agents)?.message)
			const environments = valueOf(h.queries.environments)
			const vaults = valueOf(h.queries.vaults)
			const agents = valueOf(h.queries.agents)
			const environment = model.environment || onlyOpen(environments)
			const existingVault = channelVault(vaults?.items)
			const vault = model.vault ?? existingVault ?? ""
			const select = (
				field: typeof Chosen.Type,
				label: string,
				value: string,
				rows: ReadonlyArray<readonly [string, string]>,
				description?: string,
			) =>
				Field(
					h,
					{
						id: `channel-${field}`,
						label,
						...(description === undefined ? {} : { description }),
						...fieldError(field),
					},
					(attrs) => [
						Select(h, { invalid: model.error?.field === field })
							.attrs({ ...attrs, required: field === "vault" ? undefined : "" })
							.value(value)
							.on("change", ({ value }) => Message.Chose({ field, value }))
							.children(
								rows.map(([id, name]) => h.option.key(id).attr("value", id).children(name)),
							),
					],
				)
			const more = (page: typeof Page.Type, result: typeof environments) =>
				result === undefined || result.more._tag === "End"
					? null
					: Button(h, { type: "button", variant: "outline", size: "sm" })
							.disabled(result.more._tag === "Loading")
							.on("click", Message.More({ page }))
							.children(`Load more ${page}`)
			const chosenAgent = agent ?? (model.agent || onlyOpen(agents))
			const noEnvironment =
				environments?.more._tag === "End" && open(environments.items).length === 0
			const runsAs = [
				...(agent === undefined
					? [
							select("agent", "Agent", chosenAgent, [
								["", "Choose an agent"],
								...open(agents?.items),
							]),
							more("agents", agents),
						]
					: []),
				noEnvironment
					? Callout(h, "info", [
							"Sessions on a channel run in an environment, and this workspace has none. ",
							routeLink(h, "/environments/new", Message.Navigate({ href: "/environments/new" }))
								.attrs(sx(ui.underlined))
								.children("Create an environment"),
						])
					: select("environment", "Environment", environment, [
							["", "Choose an environment"],
							...open(environments?.items),
						]),
				more("environments", environments),
			]
			const createFirst = entry.channel?.create_without_credential === true
			const unready =
				model.busy || model.cleanup !== null || environment === "" || chosenAgent === ""
			if (createFirst && !model.existing) {
				return h.section.attrs(sx(styles.page)).children(
					PageHeader(h, {
						title: `Add ${entry.name} channel`,
						breadcrumb,
						description: `Checkfu creates the channel, then a ${entry.name} app that already points at it. Install the app and paste its token to finish.`,
					}),
					h.form
						.attrs({ ...sx(styles.page), autocomplete: "off" })
						.on("submit", () => Message.CreateApp())
						.children(
							h.fieldset
								.attrs(sx(styles.fields))
								.disabled(model.busy)
								.children(h.legend.attrs(sx(ui.label)).children("Runs as"), runsAs),
							general === undefined ? null : Callout(h, "error", [general]),
							h.div.attrs(sx(styles.actions)).children(
								Button(h, { type: "submit" })
									.disabled(unready)
									.children(model.busy ? "Creating…" : `Create ${entry.name} app`),
								Button(h, { type: "button", variant: "ghost" })
									.disabled(model.busy)
									.on("click", Message.Existing({ value: true }))
									.children("I already have an app"),
							),
						),
				)
			}
			const vendorSteps = form.automatic ? [] : fillSteps(entry.channel?.steps ?? [], undefined)
			return h.section.attrs(sx(styles.page)).children(
				header,
				h.form
					.attrs({ ...sx(styles.page), autocomplete: "off" })
					.on("submit", ({ fields }) =>
						Message.Submit({
							token: Redacted.make(fields[TOKEN_FIELD] ?? ""),
							secrets: Object.fromEntries(
								form.fields
									.filter(({ secret }) => secret)
									.flatMap(({ id }) => {
										const value = fields[id]?.trim() ?? ""
										return value === "" ? [] : [[id, Redacted.make(value)]]
									}),
							),
						}),
					)
					.children(
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(model.busy || model.cleanup !== null)
							.children(
								h.legend.attrs(sx(ui.label)).children(entry.name),
								Field(
									h,
									{
										id: `channel-${TOKEN_FIELD}`,
										label: form.tokenLabel,
										description:
											"Checked with the vendor, then stored in a vault. It is never shown again.",
										...fieldError(TOKEN_FIELD),
									},
									(attrs) => [
										Input(h, { invalid: model.error?.field === TOKEN_FIELD }).attrs({
											...attrs,
											name: TOKEN_FIELD,
											type: "password",
											autocomplete: "off",
											spellcheck: "false",
											required: "",
										}),
									],
								),
								form.fields.map((field) =>
									Field(
										h,
										{
											id: `channel-${field.id}`,
											label: field.label,
											...(field.description === undefined
												? {}
												: { description: field.description }),
											...fieldError(field.id),
										},
										(attrs) => [
											field.secret
												? Input(h, { invalid: model.error?.field === field.id }).attrs({
														...attrs,
														name: field.id,
														type: "password",
														autocomplete: "off",
														spellcheck: "false",
														required: "",
													})
												: Input(h, { invalid: model.error?.field === field.id })
														.attrs({
															...attrs,
															name: field.id,
															required: "",
															...(field.tel ? { type: "tel", placeholder: "+12025550123" } : {}),
															...(field.placeholder === undefined
																? {}
																: { placeholder: field.placeholder }),
														})
														.value(model.values[field.id] ?? "")
														.on("input", ({ value }) => Message.Edited({ field: field.id, value })),
										],
									).key(field.id),
								),
								vendorSteps.length === 0
									? null
									: h.details.children(
											h.summary.attrs(sx(ui.hint)).children(`Where to find these at ${entry.name}`),
											h.ol
												.attrs(sx(styles.steps, ui.hint))
												.children(
													vendorSteps.map((step, index) => h.li.key(String(index)).children(step)),
												),
										),
							),
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(model.busy || model.cleanup !== null)
							.children(
								h.legend.attrs(sx(ui.label)).children("Runs as"),
								runsAs,
								select(
									"vault",
									"Vault for the token",
									vault,
									[
										...(existingVault === undefined
											? [["", `${CHANNEL_VAULT_NAME} (new)`] as const]
											: []),
										...open(vaults?.items),
									],
									existingVault === undefined && vault === ""
										? `A vault named ${CHANNEL_VAULT_NAME} is made when you connect.`
										: undefined,
								),
								more("vaults", vaults),
							),
						general === undefined ? null : Callout(h, "error", [general]),
						h.div.attrs(sx(styles.actions)).children(
							removalWarning(h, model.cleanup, model.busy, Message.RetryRemoval()),
							Button(h, { type: "submit" })
								.disabled(unready)
								.children(model.busy && model.cleanup === null ? "Connecting…" : "Connect"),
							createFirst
								? Button(h, { type: "button", variant: "ghost" })
										.disabled(model.busy || model.cleanup !== null)
										.on("click", Message.Existing({ value: false }))
										.children(`Create a new ${entry.name} app instead`)
								: null,
						),
					),
			)
		},
	})
	.pipe(
		Component.provide([
			ListChannelEntries.layer,
			GetChannelEntry.layer,
			ListWorkspaceItems.layer,
			CreateChannel.layer,
			RetryTokenRemoval.layer,
			CreatePendingChannel.layer,
		]),
	)

const pickerGroups = [
	{ title: "Ready in one step", hint: "Checkfu points the vendor at the channel for you." },
	{
		title: "A few steps at the vendor",
		hint: "After you connect, the channel lists what is left to set at the vendor.",
	},
	{ title: "Not available yet", hint: "The API cannot connect these channels yet." },
] as const

const pickerGroup = (entry: ChannelEntry) =>
	guidedChannel(entry.id) ? 1 : Math.max(0, channelRank(entry) - 1)

function picker(
	h: Html.H<typeof Message.Type>,
	header: ReturnType<typeof PageHeader<typeof Message.Type>>,
	agent: string | undefined,
	entries: ReadonlyArray<ChannelEntry> | undefined,
	failure: { readonly message: string } | undefined,
) {
	if (entries === undefined) {
		return h.section
			.attrs(sx(styles.page))
			.children(
				header,
				failure === undefined
					? h.p.attr("role", "status").children("Loading channels…")
					: Callout(h, "error", [failure.message]),
			)
	}
	const ordered = orderChannels(entries)
	const row = (entry: ChannelEntry, available: boolean) => {
		const href = guidedChannel(entry.id)
			? guidedChannelPath(entry.id)
			: agentChannelsPath(agent ?? "", { channel: "new", type: entry.id })
		return h.li
			.key(entry.id)
			.attrs(sx(styles.entry))
			.children(
				h.span.attrs(sx(ui.label)).children(entry.name),
				available
					? actionLink(h, href, Message.Navigate({ href }), "outline")
							.attr("aria-label", `Add ${entry.name} channel`)
							.children("Add")
					: null,
			)
	}
	return h.section.attrs(sx(styles.page)).children(
		header,
		pickerGroups.map(({ title, hint }, group) => {
			const members = ordered.filter((entry) => pickerGroup(entry) === group)
			return members.length === 0
				? null
				: h.section
						.key(title)
						.attrs({ "aria-label": title, ...sx(styles.group) })
						.children(
							h.h2.attrs(sx(ui.label)).children(title),
							h.p.attrs(sx(ui.hint)).children(hint),
							h.ul
								.attrs(sx(styles.results))
								.children(members.map((entry) => row(entry, group < 2))),
						)
		}),
	)
}
