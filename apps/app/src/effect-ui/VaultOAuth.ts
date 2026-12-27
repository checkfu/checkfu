import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Redacted, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { errorMessage } from "../api.ts"
import {
	loadOAuthStatus,
	oauthReasons,
	oauthFailureSentence,
	oauthStatusLabels,
	startOAuthConnection,
} from "../mcp-connection-api.ts"
import { defaultMcpOAuthScopes, hasMcpOAuth, mcpConnectors } from "../mcp-connectors.ts"
import { canonicalServerUrl } from "../mcp-url.ts"
import { Credential } from "./VaultData.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.lg, textAlign: "left" },
	row: { display: "flex", alignItems: "center", gap: space.md },
	form: {
		maxWidth: "32rem",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
	},
	summary: { cursor: "pointer", fontSize: font.sm, lineHeight: "1.25rem" },
	oauthFields: { marginTop: space.lg, display: "flex", flexDirection: "column", rowGap: space.lg },
})

const connectors = mcpConnectors.filter(([, entry]) => hasMcpOAuth(entry))
const Values = Schema.Struct({
	server: Schema.String,
	name: Schema.String,
	scope: Schema.String,
	client: Schema.String,
})
const initial = { server: "", name: "", scope: "", client: "" }
const emptyDraft = {
	advanced: false,
	values: initial,
	connector: "",
	serverDraft: "",
	callback: null,
	error: null,
}
const changedResource = (previous: string, next: string) => {
	const identity = canonicalServerUrl(previous.trim())
	return identity !== undefined && identity !== canonicalServerUrl(next.trim())
}
const Reservation = Schema.Struct({ id: Schema.String, server: Schema.String })
const Message = UiSchema.TaggedEnum({
	Toggled: {},
	StartedAnother: {},
	ChangedValues: {
		key: Schema.Literals(["name", "scope", "client"]),
		value: Schema.String,
	},
	EditedServer: { value: Schema.String },
	ChangedServer: { value: Schema.String },
	SelectedConnector: { id: Schema.String },
	ChangedAdvanced: { open: Schema.Boolean },
	FocusedRedirect: {},
	Submitted: {
		server: Schema.String,
		secret: Schema.Redacted(Schema.String),
		version: Schema.Int,
	},
	Refused: {
		reason: Schema.String,
		redirect: Schema.NullOr(Schema.String),
		reserved: Schema.NullOr(Reservation),
	},
	Failed: { message: Schema.String },
	Authorized: { url: Schema.String },
})
const Events = UiSchema.TaggedEnum({ ChangedConnection: {} })

class OAuthStatus extends Query.Service<OAuthStatus>()("dashboard/VaultOAuthStatus", {
	args: { vaultId: Schema.String, credentialId: Schema.String },
	success: Schema.Struct({
		state: Schema.String,
		managedByApi: Schema.Boolean,
		reason: Schema.NullOr(Schema.String),
	}),
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ vaultId, credentialId }) =>
		Effect.tryPromise({
			try: (signal) => loadOAuthStatus(vaultId, credentialId, signal),
			catch: errorMessage,
		}),
	)
}

class StartOAuth extends Command.Service<StartOAuth>()("dashboard/StartVaultOAuth", {
	args: {
		vaultId: Schema.String,
		credentialId: Schema.String,
		values: Values,
		secret: Schema.Redacted(Schema.String),
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ vaultId, credentialId, values, secret }) =>
		Effect.tryPromise({
			try: (signal) =>
				startOAuthConnection(
					new URLSearchParams({
						vault_id: vaultId,
						credential_id: credentialId,
						server_url: values.server,
						display_name: values.name.trim(),
						scope: values.scope.trim() || defaultMcpOAuthScopes(values.server),
						client_id: values.client.trim(),
						client_secret: Redacted.value(secret),
					}),
					signal,
				),
			catch: errorMessage,
		}).pipe(
			Effect.match({
				onFailure: (message) => Message.Failed({ message }),
				onSuccess: (result) =>
					result.type === "redirect"
						? Message.Authorized({ url: result.url })
						: Message.Refused({
								reason: result.reason,
								redirect: result.redirect ?? null,
								reserved:
									result.credential === undefined
										? null
										: { id: result.credential, server: values.server },
							}),
			}),
		),
	)
}

class OpenAuthorization extends Command.Service<OpenAuthorization>()(
	"dashboard/OpenVaultOAuthAuthorization",
	{
		args: { url: Schema.String },
	},
) {
	static readonly layer = this.toLayer(({ url }) => Effect.sync(() => window.location.assign(url)))
}

const managedByApiStatus = <M>(h: Html.H<M>, status: string) =>
	h.div
		.attrs(sx(styles.stack))
		.children(
			h.span
				.attrs(sx(ui.caption))
				.children(
					status === "connected" || status === "refreshing"
						? "Connected · Managed through the Vault API"
						: "Managed through the Vault API",
				),
			status === "reconnect"
				? h.p.attrs(sx(ui.controlHint)).children("Update its OAuth tokens to reconnect.")
				: null,
		)

const pendingStatus = <M>(h: Html.H<M>, failed: boolean) =>
	h.p
		.attr("role", "status")
		.attrs(sx(ui.controlHint))
		.children(failed ? "Connection status unavailable." : "Checking connection status…")

const Redirect = Html.ref("VaultOAuth.redirect", "input")
const Server = Html.ref("VaultOAuth.server", "input")
const silent = () => Component.noop

export const VaultOAuth = Html.component({
	name: "VaultOAuth",
	props: Schema.Struct({
		vaultId: Schema.String,
		credentialId: Schema.optionalKey(Schema.String),
		credentialIsOAuth: Schema.optionalKey(Schema.Boolean),
		serverUrl: Schema.optionalKey(Schema.String),
		initialConnector: Schema.optionalKey(Schema.String),
		initialServer: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		open: Schema.Boolean,
		advanced: Schema.Boolean,
		connecting: Schema.Boolean,
		version: Schema.Int,
		connector: Schema.String,
		serverDraft: Schema.String,
		reservation: Schema.NullOr(Reservation),
		callback: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
		values: Values,
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		status: {
			query: OAuthStatus,
			args: ({ props }) =>
				props.credentialId === undefined
					? undefined
					: { vaultId: props.vaultId, credentialId: props.credentialId },
		},
	},
})
	.make({
		init: ({ props }) => {
			const selected = connectors.find(([id]) => id === props.initialConnector)
			const server = selected?.[1].mcp.url ?? props.initialServer ?? ""
			return {
				...emptyDraft,
				open: server !== "",
				connecting: false,
				version: 0,
				connector: selected?.[0] ?? "",
				serverDraft: server,
				reservation: null,
				values: { ...initial, server, name: selected?.[1].name ?? "" },
			}
		},
		update: {
			Toggled: ($) => {
				const { connecting, open, reservation } = $.model
				if (connecting) {
					return $.model
				}
				if ($.props.credentialId !== undefined || reservation !== null) {
					return $.evolve({ open: !open, error: null })
				}
				return $.evolve({ ...emptyDraft, open: !open })
			},
			StartedAnother: ($) =>
				$.props.credentialId !== undefined || $.model.reservation === null
					? $.model
					: $.evolve({
							...emptyDraft,
							connecting: false,
							reservation: null,
							version: $.model.version + 1,
						}).run(Command.interrupt(StartOAuth), HtmlCommand.focus(Server, silent)),
			ChangedValues: ($, { key, value }) =>
				$.evolve({ values: { ...$.model.values, [key]: value } }),
			EditedServer: ($, { value }) => $.evolve({ serverDraft: value }),
			ChangedServer: ($, { value }) => {
				const values = { ...$.model.values, server: value }
				if (!changedResource($.model.values.server, value)) {
					return $.evolve({ values, serverDraft: value })
				}
				return $.evolve({
					values: { ...values, scope: "", client: "" },
					serverDraft: value,
					version: $.model.version + 1,
					callback: null,
					error: null,
				})
			},
			SelectedConnector: ($, { id }) => {
				const entry = connectors.find(([key]) => key === id)?.[1]
				const server = entry?.mcp.url ?? ""
				return $.evolve({
					connector: id,
					values: { ...initial, name: entry?.name ?? "", server },
					serverDraft: server,
					advanced: false,
					callback: null,
					version: $.model.version + 1,
				})
			},
			ChangedAdvanced: ($, { open }) => $.evolve({ advanced: open }),
			FocusedRedirect: ($) => $.run(HtmlCommand.select(Redirect, silent)),
			Submitted: ($, { server: enteredServer, secret, version }) => {
				const { connecting, connector, reservation, values } = $.model
				const server =
					reservation?.server ??
					$.props.serverUrl ??
					(connector === "" ? enteredServer : values.server).trim()
				if (connecting || server === "") {
					return $.model
				}
				// A submit can arrive before the URL change event or password field rerender.
				const moved = changedResource(values.server, server)
				const submitted = moved
					? { ...values, server, scope: "", client: "" }
					: { ...values, server }
				return $.evolve({
					connecting: true,
					error: null,
					values: submitted,
					serverDraft: server,
					callback: moved ? null : $.model.callback,
					version: $.model.version + 1,
				}).run(
					StartOAuth.make({
						vaultId: $.props.vaultId,
						credentialId: $.props.credentialId ?? reservation?.id ?? "",
						values: submitted,
						secret: moved || version !== $.model.version ? Redacted.make("") : secret,
					}),
				)
			},
			Refused: ($, { reason, redirect, reserved }) =>
				$.evolve({
					connecting: false,
					advanced: reason === "client_required" || $.model.advanced,
					callback: reason === "client_required" ? redirect : $.model.callback,
					reservation: reserved ?? $.model.reservation,
					error:
						oauthReasons.get(reason) ??
						"The server could not be connected. Check the URL and client details, then try again.",
				}).emit(Events.ChangedConnection()),
			Failed: ($, { message }) =>
				$.evolve({ connecting: false, error: message }).emit(Events.ChangedConnection()),
			Authorized: ($, { url }) => $.run(OpenAuthorization.make({ url })),
		},
		view: (
			h,
			{
				open,
				connecting,
				values,
				connector,
				serverDraft,
				reservation,
				version,
				advanced,
				callback,
				error,
			},
		) => {
			const { vaultId, credentialId, credentialIsOAuth, serverUrl } = h.props
			const id = `oauth-${vaultId}-${credentialId ?? "new"}`
			const connection = Option.getOrUndefined(AsyncResult.value(h.queries.status))
			const status = connection?.state ?? ""
			if (connection?.managedByApi === true) {
				return managedByApiStatus(h, status)
			}
			if (credentialIsOAuth === true && connection === undefined) {
				return pendingStatus(h, AsyncResult.isFailure(h.queries.status))
			}
			const label =
				status === "connected" || status === "refreshing" || status === "reconnect"
					? "Reconnect"
					: "Connect with OAuth"
			const target = reservation?.server ?? serverUrl ?? serverDraft
			const failure = oauthFailureSentence(status, connection?.reason ?? null)
			return h.div.attrs(sx(styles.stack)).children(
				h.div.attrs(sx(styles.row)).children(
					oauthStatusLabels.has(status)
						? h.span.attrs(sx(ui.caption)).children(oauthStatusLabels.get(status))
						: null,
					Button(h, { variant: "ghost", size: "sm" })
						.attrs({
							"aria-expanded": open ? "true" : "false",
							"aria-controls": open ? id : undefined,
						})
						.disabled(connecting)
						.on("click", Message.Toggled())
						.children(credentialId === undefined ? "Connect an MCP server" : label),
				),
				failure === null ? null : h.p.attrs(sx(ui.controlHint)).children(failure),
				!open
					? null
					: h.form
							.attrs({ id, ...sx(styles.form, styles.stack) })
							.on("submit", ({ fields }) =>
								Message.Submitted({
									server: fields.server_url ?? target,
									secret: Redacted.make(fields.client_secret ?? ""),
									version,
								}),
							)
							.children(
								h.fieldset
									.attrs(sx(ui.shrinkable, styles.stack))
									.disabled(connecting)
									.children(
										h.p
											.attrs(sx(ui.hint))
											.children(
												"Sign in with the server to let sessions use its tools. Credentials are saved privately in this vault.",
											),
										credentialId !== undefined || reservation !== null
											? null
											: Field(
													h,
													{
														id: `${id}-connector`,
														label: "Connector",
													},
													(attrs) => [
														Select(h)
															.attrs(attrs)
															.value(connector)
															.on("change", ({ value }) => Message.SelectedConnector({ id: value }))
															.children(
																h.option.attr("value", "").children("Custom MCP server"),
																connectors.map(([key, entry]) =>
																	h.option.key(key).attr("value", key).children(entry.name),
																),
															),
													],
												),
										Field(h, { id: `${id}-server`, label: "Server URL" }, (attrs) => [
											Input(h)
												.ref(Server)
												.attrs({
													...attrs,
													name: "server_url",
													type: "url",
													required: "",
													placeholder: "https://tools.example.com/mcp",
													readonly: connector !== "" ? "" : undefined,
												})
												.disabled(credentialId !== undefined || reservation !== null)
												.value(target)
												.on("input", ({ value }) => Message.EditedServer({ value }))
												.on("change", ({ value }) => Message.ChangedServer({ value })),
										]),
										credentialId !== undefined
											? null
											: Field(h, { id: `${id}-name`, label: "Connection name" }, (attrs) => [
													Input(h)
														.attrs({ ...attrs, placeholder: "Optional" })
														.value(values.name)
														.on("input", ({ value }) =>
															Message.ChangedValues({ key: "name", value }),
														),
												]),
										h.details
											.open(advanced)
											.on("toggle", ({ open }) => Message.ChangedAdvanced({ open }))
											.children(
												h.summary.attrs(sx(styles.summary)).children("Advanced OAuth settings"),
												h.div.attrs(sx(styles.oauthFields)).children(
													Field(h, { id: `${id}-scope`, label: "Scopes" }, (attrs) => [
														Input(h)
															.attrs({
																...attrs,
																placeholder:
																	defaultMcpOAuthScopes(target.trim()) ||
																	"Use the server’s default scopes",
															})
															.value(values.scope)
															.on("input", ({ value }) =>
																Message.ChangedValues({ key: "scope", value }),
															),
													]),
													callback === null
														? null
														: Field(h, { id: `${id}-callback`, label: "Redirect URI" }, (attrs) => [
																Input(h)
																	.ref(Redirect)
																	.attrs({ ...attrs, readonly: "" })
																	.value(callback)
																	.on("focus", Message.FocusedRedirect()),
															]),
													Field(h, { id: `${id}-client`, label: "OAuth client ID" }, (attrs) => [
														Input(h)
															.attrs({ ...attrs, autocomplete: "off" })
															.value(values.client)
															.on("input", ({ value }) =>
																Message.ChangedValues({ key: "client", value }),
															),
													]),
													Field(
														h,
														{ id: `${id}-secret`, label: "OAuth client secret" },
														(attrs) => [
															Input(h)
																.key(`oauth-secret-${version}`)
																.attrs({
																	...attrs,
																	name: "client_secret",
																	type: "password",
																	autocomplete: "new-password",
																}),
														],
													),
													h.p
														.attrs(sx(ui.caption))
														.children(
															"Most servers configure the client automatically. Try connecting first to discover any registration requirements.",
														),
												),
											),
										error === null ? null : Callout(h, "error", [error]),
										Button(h, { type: "submit" })
											.disabled(connecting)
											.children(connecting ? "Connecting…" : "Continue to sign in"),
									),
								credentialId !== undefined || reservation === null
									? null
									: h.div.children(
											Button(h, { type: "button", variant: "ghost", size: "sm" })
												.on("click", Message.StartedAnother())
												.children("Start another connection"),
										),
							),
			)
		},
	})
	.pipe(Component.provide([OAuthStatus.layer, StartOAuth.layer, OpenAuthorization.layer]))

class ApiSignInService extends Query.Service<ApiSignInService>()(
	"dashboard/VaultApiSignInService",
	{
		args: { target: Schema.String, header: Schema.String, value: Schema.String },
		success: Schema.NullOr(Schema.String),
		error: Schema.String,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer((binding) =>
		Effect.tryPromise({
			try: () => import("../api-sign-in.ts").then(({ signInService }) => signInService(binding)),
			catch: errorMessage,
		}),
	)
}

const signInBinding = ({ scope, send }: Credential["auth"]) => {
	const [target, ...more] = scope.targets
	return scope.match === "prefix" &&
		target !== undefined &&
		more.length === 0 &&
		send.type === "header"
		? { target, header: send.name, value: send.value }
		: undefined
}

const Reconnect = Component.lazy("ReconnectApiCredential", () =>
	import("../pages/CatalogApiSignIn.ts").then(({ CatalogApiSignIn }) => CatalogApiSignIn),
)
const ReconnectMessage = UiSchema.TaggedEnum({ Toggle: {} })

export const VaultApiOAuth = Html.component({
	name: "VaultApiOAuth",
	props: Schema.Struct({
		vaultId: Schema.String,
		credentialId: Schema.String,
		auth: Credential.fields.auth,
	}),
	model: Schema.Boolean,
	message: ReconnectMessage,
	restore: false,
	queries: {
		status: {
			query: OAuthStatus,
			args: ({ props }) => ({ vaultId: props.vaultId, credentialId: props.credentialId }),
		},
		service: { query: ApiSignInService, args: ({ props }) => signInBinding(props.auth) },
	},
})
	.make({
		init: () => false,
		update: { Toggle: ($) => !$.model },
		view: (h, open) => {
			const connection = Option.getOrUndefined(AsyncResult.value(h.queries.status))
			if (connection === undefined) {
				return pendingStatus(h, AsyncResult.isFailure(h.queries.status))
			}
			const { state, managedByApi, reason } = connection
			if (managedByApi) {
				return managedByApiStatus(h, state)
			}
			const service = Option.getOrNull(AsyncResult.value(h.queries.service))
			const failure = oauthFailureSentence(state, reason)
			return h.div.attrs(sx(styles.stack)).children(
				h.div.attrs(sx(styles.row)).children(
					oauthStatusLabels.has(state)
						? h.span.attrs(sx(ui.caption)).children(oauthStatusLabels.get(state))
						: null,
					service === null
						? null
						: Button(h, { size: "sm", variant: "ghost", type: "button" })
								.attr("aria-expanded", open ? "true" : "false")
								.on("click", ReconnectMessage.Toggle())
								.children(open ? "Cancel sign-in" : "Sign in again"),
				),
				service !== null && open
					? Reconnect(h, {
							props: {
								service,
								reconnect: { vaultId: h.props.vaultId, credentialId: h.props.credentialId },
							},
							fallback: (result) =>
								h.p
									.attr("role", result._tag === "Failure" ? "alert" : "status")
									.children(
										result._tag === "Failure" ? "Could not load sign-in." : "Loading sign-in…",
									),
						})
					: null,
				failure === null ? null : h.p.attrs(sx(ui.controlHint)).children(failure),
			)
		},
	})
	.pipe(Component.provide([OAuthStatus.layer, ApiSignInService.layer]))
