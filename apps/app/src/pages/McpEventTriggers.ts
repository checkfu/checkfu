import {
	inboundBindingsCreateMcpEventSubscription,
	inboundBindingsDiscoverMcpEvents,
	inboundBindingsListMcpEventProfiles,
	inboundBindingsListMcpEventSubscriptions,
	inboundBindingsRetrieveMcpEventSubscription,
	inboundBindingsRevokeMcpEventSubscription,
} from "@checkfu/sdk/fetch"
import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { ListVaultCredentials } from "../effect-ui/VaultData.ts"
import type { Credential } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	form: {
		display: "flex",
		flexDirection: "column",
		gap: space.md,
		maxWidth: "36rem",
		borderColor: color.border,
		borderWidth: 1,
		borderStyle: "solid",
		borderRadius: radius.lg,
		padding: space.lg,
	},
	card: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		borderColor: color.border,
		borderWidth: 1,
		borderStyle: "solid",
		borderRadius: radius.md,
		padding: space.md,
	},
	row: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.sm,
	},
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm },
})

const ArgumentHint = Schema.Struct({
	type: Schema.Literals(["string", "boolean", "integer", "number"]),
	description: Schema.optionalKey(Schema.String),
	required: Schema.optionalKey(Schema.Boolean),
	enum: Schema.optionalKey(
		Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
	),
})
type ArgumentHint = typeof ArgumentHint.Type

const EditorHint = Schema.Struct({
	name: Schema.String,
	summary: Schema.optionalKey(Schema.String),
	arguments: Schema.optionalKey(Schema.Record(Schema.String, ArgumentHint)),
})

const Profile = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	mcp_server_url: Schema.String,
	reconcile_by_subscribe: Schema.Boolean,
	editor_hints: Schema.Array(EditorHint),
})
type Profile = typeof Profile.Type

const SubscriptionStatus = Schema.Literals([
	"unconfigured",
	"ready",
	"requesting",
	"active",
	"uncertain",
	"revoked",
])
const CleanupStatus = Schema.Literals(["unclaimed", "claimed", "removed", "uncertain"])
const Subscription = Schema.Struct({
	id: Schema.String,
	automation_id: Schema.String,
	mcp_server_url: Schema.String,
	path: Schema.String,
	event: Schema.String,
	status: SubscriptionStatus,
	cleanup: CleanupStatus,
})
type Subscription = typeof Subscription.Type

const ArgValues = Schema.Record(Schema.String, Schema.String)

const Message = UiSchema.TaggedEnum({
	Open: {},
	Close: {},
	SelectedProfile: { url: Schema.String },
	SelectedVault: { value: Schema.String },
	SelectedCredential: { value: Schema.String },
	MoreVaults: {},
	MoreCredentials: {},
	Discover: {},
	Discovered: { events: Schema.Array(Schema.String) },
	SelectedEvent: { value: Schema.String },
	ChangedArg: { key: Schema.String, value: Schema.String },
	Submit: {},
	Created: { subscription: Subscription },
	RefreshSubscription: { id: Schema.String },
	Refreshed: { subscription: Subscription },
	AskRevoke: { id: Schema.String },
	CancelRevoke: {},
	RevokeSubscription: { id: Schema.String },
	Revoked: { subscription: Subscription },
	Failed: { message: Schema.String },
})
type Message = typeof Message.Type

class ListProfiles extends Query.Service<ListProfiles>()("dashboard/ListMcpEventProfiles", {
	success: Schema.Array(Profile),
	error: CollectionError,
	staleTime: 60_000,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async (signal) =>
				(await apiRequest(inboundBindingsListMcpEventProfiles, { signal })).profiles,
			catch: collectionError,
		}),
	)
}

class ListSubscriptions extends Query.Service<ListSubscriptions>()(
	"dashboard/ListMcpEventSubscriptions",
	{
		args: { automationId: Schema.String },
		success: Schema.Array(Subscription),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ automationId }) =>
		Effect.tryPromise({
			try: async (signal) =>
				(
					await apiRequest(inboundBindingsListMcpEventSubscriptions, {
						query: { automation_id: automationId },
						signal,
					})
				).data,
			catch: collectionError,
		}),
	)
}

class DiscoverEvents extends Command.Service<DiscoverEvents>()("dashboard/DiscoverMcpEvents", {
	args: {
		mcpServerUrl: Schema.String,
		vaultId: Schema.String,
		credentialId: Schema.String,
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ mcpServerUrl, vaultId, credentialId }) =>
		Effect.promise(async (signal) => {
			try {
				const { events } = await apiRequest(inboundBindingsDiscoverMcpEvents, {
					body: {
						mcp_server_url: mcpServerUrl,
						credential: { vault_id: vaultId, credential_id: credentialId },
					},
					signal,
				})
				return Message.Discovered({ events })
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

class CreateSubscription extends Command.Service<CreateSubscription>()(
	"dashboard/CreateMcpEventSubscription",
	{
		args: {
			automationId: Schema.String,
			mcpServerUrl: Schema.String,
			vaultId: Schema.String,
			credentialId: Schema.String,
			event: Schema.String,
			arguments: Schema.JsonObject,
			key: Schema.String,
		},
		success: Message,
		invalidates: ({ automationId }) => [ListSubscriptions.entry({ automationId })],
	},
) {
	static readonly layer = this.toLayer(
		({ automationId, mcpServerUrl, vaultId, credentialId, event, arguments: args, key }) =>
			Effect.promise(async (signal) => {
				try {
					const subscription = await apiRequest(inboundBindingsCreateMcpEventSubscription, {
						body: {
							automation_id: automationId,
							mcp_server_url: mcpServerUrl,
							credential: { vault_id: vaultId, credential_id: credentialId },
							event,
							...(Object.keys(args).length === 0 ? {} : { arguments: args }),
						},
						idempotencyKey: key,
						signal,
					})
					return Message.Created({ subscription })
				} catch (error) {
					return Message.Failed({ message: errorMessage(error) })
				}
			}),
	)
}

class RefreshSubscription extends Command.Service<RefreshSubscription>()(
	"dashboard/RefreshMcpEventSubscription",
	{
		args: { automationId: Schema.String, id: Schema.String },
		success: Message,
		invalidates: ({ automationId }) => [ListSubscriptions.entry({ automationId })],
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				const subscription = await apiRequest(inboundBindingsRetrieveMcpEventSubscription, {
					path: { binding_id: id },
					signal,
				})
				return Message.Refreshed({ subscription })
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

class RevokeSubscription extends Command.Service<RevokeSubscription>()(
	"dashboard/RevokeMcpEventSubscription",
	{
		args: { automationId: Schema.String, id: Schema.String },
		success: Message,
		invalidates: ({ automationId }) => [ListSubscriptions.entry({ automationId })],
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				const subscription = await apiRequest(inboundBindingsRevokeMcpEventSubscription, {
					path: { binding_id: id },
					signal,
				})
				return Message.Revoked({ subscription })
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

const statusLabel = (status: Subscription["status"]): string => {
	switch (status) {
		case "unconfigured":
		case "ready":
		case "requesting":
			return "Provisioning"
		case "active":
			return "Active"
		case "uncertain":
			return "Uncertain"
		case "revoked":
			return "Revoked"
	}
}

const cleanupLabel = (cleanup: Subscription["cleanup"]): string | null => {
	switch (cleanup) {
		case "unclaimed":
			return null
		case "claimed":
			return "Cleanup pending"
		case "removed":
			return "Cleanup removed"
		case "uncertain":
			return "Cleanup uncertain"
	}
}

const matchingCredentials = (
	credentials: ReadonlyArray<Credential>,
	mcpServerUrl: string,
): ReadonlyArray<Credential> =>
	mcpServerUrl === ""
		? []
		: credentials.filter(
				({ archived_at, custody, environmentVariable, auth: { scope } }) =>
					archived_at === null &&
					custody === "held" &&
					environmentVariable === undefined &&
					matchesBinding(scope, mcpServerUrl),
			)

const hintsForEvent = (
	profile: Profile | undefined,
	eventName: string,
): Readonly<Record<string, ArgumentHint>> => {
	if (profile === undefined || eventName === "") {
		return {}
	}
	return profile.editor_hints.find((hint) => hint.name === eventName)?.arguments ?? {}
}

const buildArguments = (
	hints: Readonly<Record<string, ArgumentHint>>,
	values: Readonly<Record<string, string>>,
):
	| { readonly ok: true; readonly args: Schema.JsonObject }
	| { readonly ok: false; readonly message: string } => {
	const result: Record<string, Schema.Json> = {}
	for (const [key, hint] of Object.entries(hints)) {
		const raw = (values[key] ?? "").trim()
		if (raw === "") {
			if (hint.required === true) {
				return { ok: false, message: `Enter a value for ${key}.` }
			}
			continue
		}
		if (hint.type === "boolean") {
			if (raw !== "true" && raw !== "false") {
				return { ok: false, message: `${key} must be true or false.` }
			}
			result[key] = raw === "true"
		} else if (hint.type === "integer") {
			const parsed = Number(raw)
			if (!Number.isInteger(parsed)) {
				return { ok: false, message: `${key} must be an integer.` }
			}
			result[key] = parsed
		} else if (hint.type === "number") {
			const parsed = Number(raw)
			if (!Number.isFinite(parsed)) {
				return { ok: false, message: `${key} must be a number.` }
			}
			result[key] = parsed
		} else {
			result[key] = raw
		}
	}
	return { ok: true, args: result }
}

const mergeSubscriptions = (
	loaded: ReadonlyArray<Subscription>,
	overrides: Readonly<Record<string, Subscription>>,
): ReadonlyArray<Subscription> => {
	const byId = new Map<string, Subscription>()
	for (const item of loaded) {
		byId.set(item.id, item)
	}
	for (const item of Object.values(overrides)) {
		byId.set(item.id, item)
	}
	return [...byId.values()]
}

export const McpEventTriggers = Html.component({
	name: "McpEventTriggers",
	props: Schema.Struct({
		automationId: Schema.String,
		archived: Schema.Boolean,
	}),
	model: Schema.Struct({
		open: Schema.Boolean,
		profileUrl: Schema.String,
		vaultId: Schema.String,
		credentialId: Schema.String,
		discovering: Schema.Boolean,
		discoveredEvents: Schema.NullOr(Schema.Array(Schema.String)),
		selectedEvent: Schema.String,
		args: ArgValues,
		submitting: Schema.Boolean,
		submitKey: Schema.NullOr(Schema.String),
		busy: Schema.NullOr(
			Schema.Struct({ id: Schema.String, action: Schema.Literals(["refresh", "revoke"]) }),
		),
		revoking: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
		overrides: Schema.Record(Schema.String, Subscription),
	}),
	message: Message,
	restore: false,
	queries: {
		profiles: { query: ListProfiles, args: () => ({}) },
		subscriptions: {
			query: ListSubscriptions,
			args: ({ props }) => ({ automationId: props.automationId }),
		},
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model }) => (model.open ? { kind: "vaults" as const } : undefined),
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ model }) =>
				model.open && model.vaultId !== "" ? { vaultId: model.vaultId } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({
			open: false,
			profileUrl: "",
			vaultId: "",
			credentialId: "",
			discovering: false,
			discoveredEvents: null,
			selectedEvent: "",
			args: {},
			submitting: false,
			submitKey: null,
			busy: null,
			revoking: null,
			error: null,
			overrides: {},
		}),
		update: {
			Open: ($) => $.evolve({ open: true, error: null }),
			Close: ($) =>
				$.model.submitting || $.model.discovering
					? $.model
					: $.evolve({ open: false, error: null, submitKey: null }),
			SelectedProfile: ($, { url }) =>
				$.evolve({
					profileUrl: url,
					credentialId: "",
					discoveredEvents: null,
					selectedEvent: "",
					args: {},
					submitKey: null,
					error: null,
				}),
			SelectedVault: ($, { value }) =>
				$.evolve({
					vaultId: value,
					credentialId: "",
					discoveredEvents: null,
					selectedEvent: "",
					submitKey: null,
					error: null,
				}),
			SelectedCredential: ($, { value }) =>
				$.evolve({
					credentialId: value,
					discoveredEvents: null,
					selectedEvent: "",
					submitKey: null,
					error: null,
				}),
			MoreVaults: ($) => $.loadMore("vaults"),
			MoreCredentials: ($) => $.loadMore("credentials"),
			Discover: ($) => {
				const { profileUrl, vaultId, credentialId, discovering } = $.model
				if (discovering || profileUrl === "" || vaultId === "" || credentialId === "") {
					return $.model
				}
				return $.evolve({ discovering: true, error: null }).run(
					DiscoverEvents.make({ mcpServerUrl: profileUrl, vaultId, credentialId }),
				)
			},
			Discovered: ($, { events }) =>
				$.evolve({
					discovering: false,
					discoveredEvents: events,
					selectedEvent: events.length === 1 ? (events[0] ?? "") : "",
					args: {},
					submitKey: null,
					error:
						events.length === 0
							? "This MCP server did not advertise any webhook-capable events."
							: null,
				}),
			SelectedEvent: ($, { value }) =>
				$.evolve({ selectedEvent: value, args: {}, submitKey: null, error: null }),
			ChangedArg: ($, { key, value }) =>
				$.evolve({ args: { ...$.model.args, [key]: value }, submitKey: null, error: null }),
			Submit: ($) => {
				const { model, props, queries } = $
				if (
					model.submitting ||
					model.profileUrl === "" ||
					model.vaultId === "" ||
					model.credentialId === "" ||
					model.selectedEvent === ""
				) {
					return model
				}
				const profile = valueOf(queries.profiles)?.find(
					(entry) => entry.mcp_server_url === model.profileUrl,
				)
				const built = buildArguments(hintsForEvent(profile, model.selectedEvent), model.args)
				if (!built.ok) {
					return $.evolve({ error: built.message })
				}
				const key = model.submitKey ?? newIdempotencyKey()
				return $.evolve({ submitting: true, submitKey: key, error: null }).run(
					CreateSubscription.make({
						automationId: props.automationId,
						mcpServerUrl: model.profileUrl,
						vaultId: model.vaultId,
						credentialId: model.credentialId,
						event: model.selectedEvent,
						arguments: built.args,
						key,
					}),
				)
			},
			Created: ($, { subscription }) =>
				$.evolve({
					open: false,
					submitting: false,
					submitKey: null,
					discoveredEvents: null,
					selectedEvent: "",
					args: {},
					error: null,
					overrides: { ...$.model.overrides, [subscription.id]: subscription },
				}),
			RefreshSubscription: ($, { id }) =>
				$.model.busy !== null
					? $.model
					: $.evolve({ busy: { id, action: "refresh" }, error: null }).run(
							RefreshSubscription.make({ automationId: $.props.automationId, id }),
						),
			Refreshed: ($, { subscription }) =>
				$.evolve({
					busy: null,
					error: null,
					overrides: { ...$.model.overrides, [subscription.id]: subscription },
				}),
			AskRevoke: ($, { id }) => ($.model.busy === null ? $.evolve({ revoking: id }) : $.model),
			CancelRevoke: ($) => ($.model.busy === null ? $.evolve({ revoking: null }) : $.model),
			RevokeSubscription: ($, { id }) =>
				$.model.busy !== null
					? $.model
					: $.evolve({ busy: { id, action: "revoke" }, error: null }).run(
							RevokeSubscription.make({ automationId: $.props.automationId, id }),
						),
			Revoked: ($, { subscription }) =>
				$.evolve({
					busy: null,
					revoking: null,
					error: null,
					overrides: { ...$.model.overrides, [subscription.id]: subscription },
				}),
			Failed: ($, { message }) =>
				$.evolve({
					discovering: false,
					submitting: false,
					busy: null,
					error: message,
				}),
		},
		view: (h, model) => {
			const { props, queries } = h
			const approved = valueOf(queries.profiles)
			const profiles = approved ?? []
			const loaded = valueOf(queries.subscriptions)
			const subscriptions = mergeSubscriptions(loaded ?? [], model.overrides)
			const vaults = valueOf(queries.vaults)
			const credentials = valueOf(queries.credentials)
			const selectedProfile = profiles.find((entry) => entry.mcp_server_url === model.profileUrl)
			const eligibleCredentials = matchingCredentials(credentials?.items ?? [], model.profileUrl)
			const hints = hintsForEvent(selectedProfile, model.selectedEvent)
			const queryError =
				errorOf(queries.profiles)?.message ??
				errorOf(queries.subscriptions)?.message ??
				errorOf(queries.vaults)?.message ??
				errorOf(queries.credentials)?.message
			const error = model.error ?? queryError

			const selectField = (
				id: string,
				label: string,
				value: string,
				options: ReadonlyArray<readonly [string, string]>,
				onChange: (input: { readonly value: string }) => Message,
				disabled = false,
			) =>
				Field(h, { id, label }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(value)
						.disabled(disabled)
						.on("change", onChange)
						.children(
							h.option.attr("value", "").children(`Choose ${label.toLowerCase()}`),
							options.map(([optionValue, text]) =>
								h.option.key(optionValue).attr("value", optionValue).children(text),
							),
						),
				])

			return h.section.attrs({ "aria-label": "Managed MCP events", ...sx(styles.stack) }).children(
				h.h3.attrs(sx(ui.label)).children("Managed MCP events"),
				h.p
					.attrs(sx(ui.hint))
					.children(
						"Subscribe to webhook-capable events from an approved MCP server through a workspace Vault. Signing material stays in Vault custody.",
					),
				subscriptions.length === 0
					? loaded === undefined
						? queryError === undefined
							? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading MCP events…")
							: null
						: h.p.attrs(sx(ui.hint)).children("No MCP event subscriptions are configured.")
					: h.div.attrs(sx(styles.stack)).children(
							subscriptions.map((sub) => {
								const cleanup = cleanupLabel(sub.cleanup)
								const busy = model.busy?.id === sub.id ? model.busy.action : null
								const locked = model.busy !== null
								return h.div
									.key(sub.id)
									.attrs(sx(styles.card))
									.children(
										h.div
											.attrs(sx(styles.row))
											.children(
												h.strong.children(sub.event),
												h.span
													.attrs({ role: "status", ...sx(ui.hint) })
													.children(
														cleanup === null
															? statusLabel(sub.status)
															: `${statusLabel(sub.status)} · ${cleanup}`,
													),
											),
										h.p.attrs(sx(ui.hint)).children(sub.mcp_server_url),
										h.code.attrs(sx(ui.code)).children(sub.path),
										h.div.attrs(sx(styles.actions)).children(
											Button(h, { size: "sm", variant: "outline" })
												.disabled(locked)
												.on("click", Message.RefreshSubscription({ id: sub.id }))
												.children(busy === "refresh" ? "Refreshing…" : "Refresh status"),
											sub.status === "revoked" || model.revoking === sub.id
												? null
												: Button(h, { size: "sm", variant: "outline" })
														.disabled(locked)
														.on("click", Message.AskRevoke({ id: sub.id }))
														.children("Revoke"),
										),
										model.revoking === sub.id
											? ConfirmAction(h, {
													id: `revoke-${sub.id}`,
													label: busy === "revoke" ? "Revoking…" : "Revoke MCP subscription",
													description:
														"Revoke this subscription? Its events stop starting this Automation. This cannot be undone.",
													pending: locked,
													confirm: Message.RevokeSubscription({ id: sub.id }),
													cancel: Message.CancelRevoke(),
												})
											: null,
									)
							}),
						),
				error === null || error === undefined ? null : Callout(h, "error", [error]),
				props.archived
					? null
					: !model.open
						? approved === undefined
							? null
							: profiles.length === 0
								? h.p
										.attrs(sx(ui.hint))
										.children("No approved MCP event profiles are configured on this deployment.")
								: h.div.children(
										Button(h, { variant: "outline", size: "sm" })
											.on("click", Message.Open())
											.children("Add MCP event trigger"),
									)
						: h.form
								.attrs({ "aria-label": "Add MCP event trigger", ...sx(styles.form) })
								.on("submit", () => Message.Submit())
								.children(
									selectField(
										"mcp-event-profile",
										"MCP source",
										model.profileUrl,
										profiles.map((profile) => [
											profile.mcp_server_url,
											`${profile.name} (${profile.mcp_server_url})`,
										]),
										({ value }) => Message.SelectedProfile({ url: value }),
										model.submitting || model.discovering,
									),
									selectField(
										"mcp-event-vault",
										"Vault",
										model.vaultId,
										(vaults?.items ?? [])
											.filter(({ archived }) => !archived)
											.map(({ id, name }) => [id, name]),
										Message.SelectedVault,
										model.submitting || model.discovering,
									),
									vaults === undefined || vaults.more._tag === "End"
										? null
										: Button(h, { type: "button", size: "sm", variant: "outline" })
												.disabled(vaults.more._tag === "Loading")
												.on("click", Message.MoreVaults())
												.children("Load more Vaults"),
									model.vaultId === "" || model.profileUrl === ""
										? null
										: selectField(
												"mcp-event-credential",
												"Credential",
												model.credentialId,
												eligibleCredentials.map(({ id, display_name }) => [id, display_name ?? id]),
												Message.SelectedCredential,
												model.submitting || model.discovering,
											),
									credentials === undefined || credentials.more._tag === "End"
										? null
										: Button(h, { type: "button", size: "sm", variant: "outline" })
												.disabled(credentials.more._tag === "Loading")
												.on("click", Message.MoreCredentials())
												.children("Load more credentials"),
									model.vaultId !== "" &&
										model.profileUrl !== "" &&
										credentials !== undefined &&
										eligibleCredentials.length === 0
										? h.p
												.attrs(sx(ui.hint))
												.children(
													"This Vault has no held credential scoped to the selected MCP server URL.",
												)
										: null,
									h.div.attrs(sx(styles.actions)).children(
										Button(h, { type: "button", size: "sm", variant: "outline" })
											.disabled(
												model.discovering ||
													model.submitting ||
													model.profileUrl === "" ||
													model.vaultId === "" ||
													model.credentialId === "",
											)
											.on("click", Message.Discover())
											.children(model.discovering ? "Discovering…" : "Discover events"),
									),
									model.discoveredEvents === null || model.discoveredEvents.length === 0
										? null
										: selectField(
												"mcp-event-name",
												"MCP event",
												model.selectedEvent,
												model.discoveredEvents.map((event) => [event, event]),
												Message.SelectedEvent,
												model.submitting,
											),
									Object.entries(hints).length === 0
										? null
										: Object.entries(hints).map(([argKey, hint]) => {
												const fieldId = `mcp-event-arg-${argKey}`
												const label = hint.required === true ? `${argKey} (required)` : argKey
												const value = model.args[argKey] ?? ""
												const choices = hint.enum
												if (choices !== undefined && choices.length > 0) {
													return Field(
														h,
														{
															id: fieldId,
															label,
															...(hint.description === undefined
																? {}
																: { description: hint.description }),
														},
														(attrs) => [
															Select(h)
																.attrs(attrs)
																.value(value)
																.disabled(model.submitting)
																.on("change", ({ value: next }) =>
																	Message.ChangedArg({ key: argKey, value: next }),
																)
																.children(
																	h.option.attr("value", "").children(`Choose ${argKey}`),
																	choices.map((choice) => {
																		const text = String(choice)
																		return h.option.key(text).attr("value", text).children(text)
																	}),
																),
														],
													)
												}
												if (hint.type === "boolean") {
													return Field(
														h,
														{
															id: fieldId,
															label,
															...(hint.description === undefined
																? {}
																: { description: hint.description }),
														},
														(attrs) => [
															Select(h)
																.attrs(attrs)
																.value(value)
																.disabled(model.submitting)
																.on("change", ({ value: next }) =>
																	Message.ChangedArg({ key: argKey, value: next }),
																)
																.children(
																	h.option.attr("value", "").children(`Choose ${argKey}`),
																	h.option.attr("value", "true").children("true"),
																	h.option.attr("value", "false").children("false"),
																),
														],
													)
												}
												return Field(
													h,
													{
														id: fieldId,
														label,
														...(hint.description === undefined
															? {}
															: { description: hint.description }),
													},
													(attrs) => [
														Input(h)
															.attrs({
																...attrs,
																type:
																	hint.type === "integer" || hint.type === "number"
																		? "number"
																		: "text",
															})
															.value(value)
															.disabled(model.submitting)
															.on("input", ({ value: next }) =>
																Message.ChangedArg({ key: argKey, value: next }),
															),
													],
												)
											}),
									h.div.attrs(sx(styles.actions)).children(
										Button(h, { type: "submit", size: "sm" })
											.disabled(
												model.submitting ||
													model.profileUrl === "" ||
													model.vaultId === "" ||
													model.credentialId === "" ||
													model.selectedEvent === "",
											)
											.children(model.submitting ? "Subscribing…" : "Subscribe to MCP event"),
										Button(h, { type: "button", size: "sm", variant: "outline" })
											.disabled(model.submitting || model.discovering)
											.on("click", Message.Close())
											.children("Cancel"),
									),
								),
			)
		},
	})
	.pipe(
		Component.provide([
			ListProfiles.layer,
			ListSubscriptions.layer,
			ListWorkspaceItems.layer,
			ListVaultCredentials.layer,
			DiscoverEvents.layer,
			CreateSubscription.layer,
			RefreshSubscription.layer,
			RevokeSubscription.layer,
		]),
	)
