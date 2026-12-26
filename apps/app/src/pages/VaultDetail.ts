import { Chip, DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { matchesBinding, parsedUrl } from "@checkfu/sdk/CredentialTargetUrl"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Head, Query, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { checkfu } from "../api.ts"
import { catalogOrigin } from "../catalog-navigation.ts"
import { actionLink, CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import { hrefWith, Navigate, withAnchor } from "../effect-ui/Navigation.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"
import { ConfirmAction, Erasure } from "../effect-ui/ConfirmAction.ts"
import { SignInNewTab } from "../effect-ui/SignInNewTab.ts"
import { styles } from "../effect-ui/VaultControls.ts"
import { VaultCredentialActions } from "../effect-ui/VaultCredentialActions.ts"
import {
	Credential,
	credentialErasing,
	credentialView,
	Custody,
	GetVault,
	ListVaultCredentials,
	Outcome,
	owedBy,
	RefreshVault,
	Vault,
	WriteVault,
} from "../effect-ui/VaultData.ts"
import { VaultApiOAuth, VaultOAuth } from "../effect-ui/VaultOAuth.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import { signInSearch } from "../return-to.ts"

const VaultUses = Component.lazy("VaultUses", () =>
	import("./VaultUses.ts").then(({ VaultUses }) => VaultUses),
)
const ConnectionCheck = Component.lazy("VaultConnectionCheck", () =>
	import("./ConnectionCheck.ts").then(({ ConnectionCheck }) => ConnectionCheck),
)

const ConnectionAgentPicker = Component.lazy("ConnectionAgentPicker", () =>
	import("./ConnectionAgentPicker.ts").then(({ ConnectionAgentPicker }) => ConnectionAgentPicker),
)

const VaultCredentialForm = Component.lazy("VaultCredentialForm", () =>
	import("../effect-ui/VaultCredentialForm.ts").then(
		({ VaultCredentialForm }) => VaultCredentialForm,
	),
)

const Pending = Schema.Literals(["ArchiveVault", "DeleteVault"])
const ArchiveTrigger = Html.ref("VaultDetail.archiveTrigger", "button")
const DeleteTrigger = Html.ref("VaultDetail.deleteTrigger", "button")
const CheckTrigger = Html.ref("VaultDetail.checkTrigger", "button")
const AgentTrigger = Html.ref("VaultDetail.agentTrigger", "button")
const InspectionHeading = Html.ref("VaultDetail.inspectionHeading", "h3")
const Watch = Schema.Struct({ before: Schema.String, receipts: Schema.Int })
const Inspection = Schema.Struct({
	id: Schema.String,
	target: Schema.String,
	mode: Schema.Literals(["check", "agent"]),
})
const isServerUrl = (value: string) => parsedUrl(value, false) !== undefined && !value.includes("#")
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Observed: { signedOut: Schema.Boolean },
	Refresh: {},
	CredentialFormToggled: { open: Schema.Boolean },
	Changes: { custody: Schema.NullOr(Custody), before: Schema.String },
	LoadMore: {},
	Inspect: Inspection.fields,
	InspectTarget: { target: Schema.String },
	CloseInspection: {},
	Ask: { action: Erasure },
	Cancel: {},
	Confirm: {},
	Written: { result: Outcome },
})
type Message = typeof Message.Type

const lifecycle = <M>(h: Html.H<M>, archived: string | null) =>
	archived === null ? Chip(h, "Active", "green") : Chip(h, "Archived", "gray")
const custodyTone = { storing: "yellow", held: "green", erasing: "yellow", erased: "gray" } as const

const readyToPoll = <A>(query: AsyncResult.AsyncResult<A, typeof CollectionError.Type>) =>
	!query.waiting && errorOf(query)?.signedOut !== true

function tracksErasure(vault: Vault | undefined, fields: typeof Watch.Type | null) {
	return fields !== null || (vault !== undefined && owedBy(vault) > 0)
}

function outstanding(vault: Vault, watch: typeof Watch.Type | null) {
	return watch === null || Date.parse(vault.updated_at) > Date.parse(watch.before)
		? owedBy(vault)
		: Math.max(owedBy(vault), watch.receipts)
}

function withErasure(watch: typeof Watch.Type | null, before: string, count: number) {
	return {
		before: watch !== null && Date.parse(watch.before) > Date.parse(before) ? watch.before : before,
		receipts: (watch?.receipts ?? 0) + count,
	}
}

function oauthServer(credential: Credential, writable: boolean) {
	const { scope, send } = credential.auth
	return writable &&
		credential.archived_at === null &&
		scope.match === "exact" &&
		scope.targets.length === 1 &&
		send.type === "header" &&
		send.name.toLowerCase() === "authorization" &&
		send.value.toLowerCase() === "bearer {token}"
		? scope.targets[0]
		: undefined
}

const active = ({ archived_at, auth, environmentVariable }: Credential) =>
	archived_at === null && environmentVariable === undefined && auth.scope.match === "prefix"

const bothCover = (row: Credential, other: Credential) =>
	row.id !== other.id &&
	active(row) &&
	active(other) &&
	row.auth.scope.targets.some((target) => other.auth.scope.targets.includes(target))

const sendRule = ({ auth: { send } }: Credential) => {
	const { type } = send
	if (send.type === "header") {
		return `${send.name}: ${send.value}`
	}
	if (send.type === "path_prefix") {
		return `Path prefix ${send.prefix}`
	}
	if (send.type === "query") {
		return `Query parameter ${send.name}`
	}
	if (send.type === "jwt_bearer") {
		return send.token_url === undefined
			? "Signed token request (jwt_bearer)"
			: `Access token from ${send.token_url} (jwt_bearer)`
	}
	if (send.type === "client_credentials") {
		return `Access token from ${send.token_url} (client_credentials)`
	}
	if (send.type === "basic") {
		return `Basic auth, user ${send.username === "" ? "(empty)" : send.username}`
	}
	// A server newer than this page can answer with a form it does not know.
	return type
}

function InspectConnection(
	h: Html.H<Message>,
	vault: Vault,
	credential: Credential,
	{ target, mode }: typeof Inspection.Type,
) {
	const checking = mode === "check"
	const id = checking ? "vault-connection-check" : "vault-agent-connection"
	const title = checking ? "Check connection" : "Use with an Agent"
	const scope = credential.auth.scope
	const targets = scope.targets.filter(isServerUrl)
	const selected = isServerUrl(target) && matchesBinding(scope, target)
	const connection = { vault_id: vault.id, credential_id: credential.id, server_url: target }
	const label = `${vault.display_name} · ${credential.display_name || shortId(credential.id)}`
	const key = JSON.stringify([connection, credential.updated_at])
	return h.section.attrs({ id, ...sx(styles.section), "aria-labelledby": `${id}-title` }).children(
		h.div.attrs(sx(styles.inspectionHeader)).children(
			h.h3
				.ref(InspectionHeading)
				.attrs({ id: `${id}-title`, tabindex: "-1", ...sx(ui.label) })
				.children(title),
			Button(h, { size: "sm", variant: "ghost" })
				.on("click", Message.CloseInspection())
				.children("Close inspection"),
		),
		scope.match === "prefix"
			? Field(h, { id: `${id}-target`, label: "MCP server URL" }, (attrs) => [
					Input(h)
						.attrs({ ...attrs, type: "url" })
						.value(target)
						.on("input", ({ value }) => Message.InspectTarget({ target: value })),
				])
			: targets.length > 1 &&
					Field(h, { id: `${id}-target`, label: "MCP server URL" }, (attrs) => [
						Select(h)
							.attrs(attrs)
							.value(target)
							.on("change", ({ value }) => Message.InspectTarget({ target: value }))
							.children(targets.map((url) => h.option.key(url).attr("value", url).children(url))),
					]),
		!selected
			? h.p
					.attr("role", "status")
					.attrs(sx(ui.controlHint))
					.children(
						scope.match === "prefix"
							? `Enter the address of an MCP server under ${scope.targets.join(", ")}. A REST API has no tools to list; an Agent uses it through an OpenAPI toolset.`
							: "Choose an HTTPS endpoint in this credential’s scope.",
					)
			: checking
				? ConnectionCheck(h, {
						key,
						props: { id, connection, label, reconnectHref: `#vault-credential-${credential.id}` },
						fallback: (result) =>
							h.p
								.attr("role", result._tag === "Failure" ? "alert" : "status")
								.children(
									result._tag === "Failure"
										? "Could not load the connection check."
										: "Loading connection check…",
								),
					})
				: ConnectionAgentPicker(h, {
						key,
						props: { connection, label },
						fallback: (result) =>
							h.p
								.attr("role", result._tag === "Failure" ? "alert" : "status")
								.children(
									result._tag === "Failure"
										? "Could not load Agent setup."
										: "Loading Agent setup…",
								),
					}),
	)
}

const CredentialKey = { vaultId: Schema.String, credentialId: Schema.String }

class GetVaultCredential extends Query.Service<GetVaultCredential>()(
	"dashboard/GetVaultCredential",
	{
		args: CredentialKey,
		success: Credential,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ vaultId, credentialId }) =>
		Effect.tryPromise({
			try: async (signal) =>
				credentialView(await checkfu.vaults.credentials.retrieve(vaultId, credentialId, signal)),
			catch: collectionError,
		}),
	)
}

class RefreshSelectedCredential extends Command.Service<RefreshSelectedCredential>()(
	"dashboard/RefreshSelectedCredential",
	{
		args: CredentialKey,
		invalidates: (args) => [
			GetVault.entry({ vaultId: args.vaultId }),
			GetVaultCredential.entry(args),
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const VaultDetail = Html.component({
	name: "VaultDetail",
	props: Schema.Struct({
		vaultId: Schema.String,
		connector: Schema.optionalKey(Schema.String),
		server: Schema.optionalKey(Schema.String),
		credential: Schema.optionalKey(Schema.String),
		from: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		watch: Schema.NullOr(Watch),
		before: Schema.String,
		pending: Schema.NullOr(Pending),
		confirming: Schema.NullOr(Erasure),
		removed: Schema.NullOr(Vault),
		error: Schema.NullOr(Schema.String),
		inspection: Schema.NullOr(Inspection),
		credentialForm: Schema.Literals(["unopened", "open", "collapsed"]),
	}),
	message: Message,
	restore: false,
	queries: {
		vault: {
			query: GetVault,
			args: ({ model, props }) => (model.removed === null ? { vaultId: props.vaultId } : undefined),
			restore: false,
			onChange: (result) => Message.Observed({ signedOut: errorOf(result)?.signedOut === true }),
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ model, props }) =>
				model.removed === null && props.credential === undefined
					? { vaultId: props.vaultId }
					: undefined,
			restore: false,
			onChange: (result) => Message.Observed({ signedOut: errorOf(result)?.signedOut === true }),
		},
		focusedCredential: {
			query: GetVaultCredential,
			args: ({ model, props }) =>
				model.removed === null && props.credential !== undefined
					? { vaultId: props.vaultId, credentialId: props.credential }
					: undefined,
			restore: false,
			onChange: (result) => Message.Observed({ signedOut: errorOf(result)?.signedOut === true }),
		},
	},
})
	.make({
		head: ({ model, queries }) => {
			const vault = model.removed ?? valueOf(queries.vault)
			const error = errorOf(queries.vault)
			return vault === undefined || error?.signedOut === true || error?.unavailable === true
				? []
				: [Head.title(`${vault.display_name} · Checkfu`)]
		},
		init: ({ props }) => ({
			watch: null,
			before: "",
			pending: null,
			confirming: null,
			removed: null,
			error: null,
			inspection: null,
			credentialForm:
				props.connector !== undefined || props.server !== undefined ? "open" : "unopened",
		}),
		subscriptions: ({ model, queries }) => {
			const vault = valueOf(queries.vault)
			const focused = valueOf(queries.focusedCredential)
			const listed = valueOf(queries.credentials)
			const rows = focused === undefined ? (listed?.items ?? []) : [focused]
			return [
				model.removed === null &&
					readyToPoll(queries.vault) &&
					readyToPoll(queries.credentials) &&
					readyToPoll(queries.focusedCredential) &&
					listed?.more._tag !== "Loading" &&
					(tracksErasure(vault, model.watch) ||
						rows.some((credential) =>
							credentialErasing(credential, vault !== undefined && vault.archived_at !== null),
						)) &&
					Subscription.make(
						"vault-erasure",
						Stream.tick("2 seconds").pipe(
							Stream.drop(1),
							Stream.filter(() => document.visibilityState !== "hidden" && navigator.onLine),
							Stream.as(Message.Refresh()),
						),
					),
			]
		},
		update: ($, message) => {
			const vault = valueOf($.queries.vault)
			const { vaultId, connector, server, credential, from } = $.props
			const { watch, before, pending, confirming, removed } = $.model
			const refresh =
				credential === undefined
					? RefreshVault.make({ vaultId })
					: RefreshSelectedCredential.make({ vaultId, credentialId: credential })
			const write = (action: typeof Pending.Type) =>
				WriteVault.make({ vaultId, action: { _tag: action } }).pipe(
					Command.map((result) => Message.Written({ result })),
				)
			switch (message._tag) {
				case "CredentialFormToggled":
					return $.evolve({
						credentialForm: message.open
							? "open"
							: $.model.credentialForm === "open"
								? "collapsed"
								: $.model.credentialForm,
					})
				case "Navigate":
					return $.run(Navigate.make({ href: message.href }))
				case "Observed":
					if (removed !== null) {
						return $.model
					}
					if (message.signedOut) {
						if (vault !== undefined && $.model.credentialForm !== "unopened") {
							return $.model
						}
						const destination = hrefWith(`/vaults/${encodeURIComponent(vaultId)}`, {
							connector,
							server,
							credential,
							from: catalogOrigin(from, "/vaults"),
						})
						return $.run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(destination)),
								replace: true,
							}),
						)
					}
					return watch !== null &&
						vault !== undefined &&
						Date.parse(vault.updated_at) > Date.parse(watch.before) &&
						owedBy(vault) === 0
						? $.evolve({ watch: null })
						: $.model
				case "Refresh":
					return removed === null ? $.run(refresh) : $.model
				case "Changes":
					return message.custody === "erasing"
						? $.evolve({ watch: withErasure(watch, message.before, 1) }).run(refresh)
						: $.run(refresh)
				case "LoadMore":
					return $.loadMore("credentials")
				case "Inspect":
					return $.evolve({
						inspection: { id: message.id, target: message.target, mode: message.mode },
					}).run(HtmlCommand.focus(InspectionHeading, () => Component.noop))
				case "InspectTarget":
					return $.model.inspection === null
						? $.model
						: $.evolve({ inspection: { ...$.model.inspection, target: message.target } })
				case "CloseInspection": {
					const { inspection } = $.model
					if (inspection === null) {
						return $.model
					}
					const trigger = inspection.mode === "check" ? CheckTrigger : AgentTrigger
					return $.evolve({ inspection: null }).run(
						HtmlCommand.focus(trigger.at(inspection.id), () => Component.noop),
					)
				}
				case "Ask":
					return pending === null ? $.evolve({ confirming: message.action }) : $.model
				case "Cancel":
					return pending !== null || confirming === null
						? $.model
						: $.evolve({ confirming: null }).run(
								HtmlCommand.focus(
									confirming === "archive" ? ArchiveTrigger : DeleteTrigger,
									() => Component.noop,
								),
							)
				case "Confirm": {
					if (vault === undefined || confirming === null || pending !== null) {
						return $.model
					}
					const action = confirming === "archive" ? "ArchiveVault" : "DeleteVault"
					return $.evolve({ pending: action, error: null, before: vault.updated_at }).run(
						write(action),
					)
				}
				case "Written": {
					const { result } = message
					switch (result._tag) {
						case "DeletedVault":
							return vault !== undefined &&
								vault.custody.storing + vault.custody.held + vault.custody.erasing > 0
								? $.evolve({ removed: vault, pending: null })
								: $.run(Navigate.make({ href: catalogOrigin(from, "/vaults") ?? "/vaults" }))
						case "Completed":
							return $.evolve({
								pending: null,
								confirming: null,
								watch: result.custody === "erasing" ? withErasure(watch, before, 0) : watch,
							}).run(refresh)
						case "Failed":
							return $.evolve({
								pending: null,
								error: result.signedOut ? null : result.message,
							}).run(refresh)
						default:
							return $.model
					}
				}
			}
		},
		view: (h, { pending, confirming, watch, removed, error, inspection, credentialForm }) => {
			const vault = removed ?? valueOf(h.queries.vault)
			const readError = errorOf(h.queries.vault)
			const focusedView = h.props.credential !== undefined
			const focused = valueOf(h.queries.focusedCredential)
			const listed = listOf(h.queries.credentials, ({ items }) => items)
			const rows = focusedView ? (focused === undefined ? undefined : [focused]) : listed?.items
			const loadError = focusedView
				? errorOf(h.queries.focusedCredential)
				: (errorOf(h.queries.credentials) ??
					(listed?.more._tag === "Failed" ? listed.more.error : undefined))
			const signedOut = readError?.signedOut === true || loadError?.signedOut === true
			const from = catalogOrigin(h.props.from, "/vaults")
			const vaultsPath = from ?? hrefWith("/vaults", { connector: h.props.connector })
			const back =
				from === undefined || removed !== null ? vaultsPath : withAnchor(from, h.props.vaultId)
			const toVaults = Message.Navigate({ href: back })
			const breadcrumb = [routeLink(h, back, toVaults).children("Vaults")]
			if (vault === undefined) {
				return readError === undefined
					? h.p.attr("role", "status").children("Loading vault…")
					: loadFailure(h, {
							resource: "Vault",
							error: readError,
							list: {
								href: vaultsPath,
								label: "Vaults",
								open: Message.Navigate({ href: vaultsPath }),
							},
							retry: Message.Refresh(),
						})
			}
			if (removed !== null) {
				return h.div
					.attrs(sx(styles.root))
					.children(
						PageHeader(h, { title: vault.display_name, id: vault.id, breadcrumb }),
						Callout(h, "info", [
							"This vault is deleted. Its secrets are still being erased in the background. New requests using these credentials are refused. ",
							Button(h, { variant: "ghost", size: "sm" })
								.on("click", toVaults)
								.children("Back to vaults"),
						]),
					)
			}
			const writable = vault.archived_at === null
			const allCredentialsPath = hrefWith(`/vaults/${encodeURIComponent(vault.id)}`, { from })
			const inspected =
				writable && inspection !== null
					? rows?.find(
							({ id, archived_at, custody }) =>
								id === inspection.id && archived_at === null && custody === "held",
						)
					: undefined
			const connector = mcpConnector(h.props.connector)
			const incomplete =
				!focusedView &&
				listed?.more._tag === "End" &&
				typeof listed.pages.at(-1)?.next_page === "string"
			const firstCredential =
				!incomplete &&
				writable &&
				!focusedView &&
				h.props.connector === undefined &&
				h.props.server === undefined &&
				rows?.length === 0 &&
				loadError === undefined
			const blocked = pending !== null
			const owed = outstanding(vault, watch)
			const refresh = Message.Refresh()
			const setupProps = {
				vaultId: vault.id,
				...(h.props.connector === undefined ? {} : { initialConnector: h.props.connector }),
				...(h.props.server === undefined ? {} : { initialServer: h.props.server }),
			}
			const credentialsSection = {
				id: "vault-credentials",
				"aria-labelledby": "vault-credentials-title",
				...sx(styles.section),
			}
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: vault.display_name,
					id: vault.id,
					breadcrumb,
					accessory: [lifecycle(h, vault.archived_at)],
					actions: focusedView
						? [
								actionLink(
									h,
									allCredentialsPath,
									Message.Navigate({ href: allCredentialsPath }),
									"outline",
								).children("Show all credentials"),
							]
						: [],
				}),
				owed === 0
					? null
					: Callout(h, "info", [
							owed === 1
								? "1 secret is still being erased."
								: `${owed} secrets are still being erased.`,
							" Erasure continues in the background. New requests using these credentials are refused.",
						]),
				h.section.attrs(credentialsSection).children(
					h.h2
						.attrs({ id: "vault-credentials-title", ...sx(ui.label) })
						.children(focusedView ? "Selected credential" : "Credentials"),
					focusedView || connector === undefined || !writable
						? null
						: h.p
								.attrs(sx(ui.hint))
								.children(
									`Save the ${connector.name} connection here. Then choose Use with an Agent beside the account.`,
								),
					signedOut
						? Callout(h, "error", [
								"Sign in again, then return here. What you entered is still here. ",
								SignInNewTab(h),
							])
						: null,
					loadError === undefined || signedOut
						? null
						: Callout(h, "error", [
								loadError.message,
								focusedView &&
									!loadError.unavailable &&
									Button(h, { variant: "outline", size: "sm" })
										.on("click", refresh)
										.children("Try again"),
							]),
					rows === undefined && loadError === undefined
						? h.p
								.attr("role", "status")
								.children(focusedView ? "Loading credential…" : "Loading credentials…")
						: null,
					incomplete
						? Callout(h, "error", [
								"Credential list may be incomplete. The server returned a blank or repeated page token.",
								Button(h, { variant: "outline", size: "sm" })
									.on("click", refresh)
									.children("Try again"),
							])
						: null,
					rows !== undefined && !firstCredential && (rows.length > 0 || !incomplete)
						? DataTable(h, {
								rows,
								stackOnSmall: true,
								rowKey: (row) => row.id,
								empty: "No credentials in this vault.",
								rowDetail: (row) =>
									inspection !== null && inspected?.id === row.id
										? { content: InspectConnection(h, vault, row, inspection), hidden: false }
										: undefined,
								columns: [
									{
										key: "name",
										heading: "Name",
										cell: (row) =>
											h.div
												.attrs(sx(styles.stack))
												.children(
													h.span
														.attrs({ id: `vault-credential-${row.id}`, ...sx(ui.cellText) })
														.children(row.display_name ?? shortId(row.id)),
													row.environmentVariable === undefined
														? null
														: h.span
																.attrs(sx(ui.hint))
																.children(
																	"Environment variable ",
																	h.code.attrs(sx(ui.code)).children(row.environmentVariable.name),
																),
												),
									},
									{
										key: "server",
										heading: "Sent to",
										style: ui.codeSmall,
										cell: (row) =>
											h.div.attrs(sx(styles.stack)).children(
												(row.environmentVariable?.hosts ?? row.auth.scope.targets).map((target) =>
													h.div.key(target).children(target),
												),
												h.div.attrs(sx(ui.muted)).children(sendRule(row)),
											),
									},
									{
										key: "status",
										heading: "Status",
										cell: (row) =>
											h.div
												.attrs(sx(styles.stack))
												.children(
													lifecycle(h, row.archived_at),
													rows.some((other) => bothCover(row, other))
														? h.span
																.attrs(sx(ui.hint))
																.children(
																	"Another active credential covers this address. Archive the one you no longer use, or name one when you start a session.",
																)
														: null,
												),
									},
									{
										key: "secret",
										heading: "Secret",
										cell: (row) =>
											Chip(
												h,
												row.custody.charAt(0).toUpperCase() + row.custody.slice(1),
												custodyTone[row.custody],
											),
									},
									{
										key: "updated",
										heading: "Updated",
										style: ui.muted,
										cell: (row) => timeAgo(row.updated_at),
									},
									{
										key: "actions",
										heading: "",
										style: ui.rightAligned,
										cell: (credential) => {
											const server = oauthServer(credential, writable)
											const { scope } = credential.auth
											const target = scope.targets.find(isServerUrl)
											// A prefix covers hosts, often a REST API; which MCP server to check is the person's to say.
											const inspectTarget = scope.match === "exact" ? (target ?? "") : ""
											const name = credential.display_name || shortId(credential.id)
											const selected = inspected?.id === credential.id
											const checking = selected && inspection?.mode === "check"
											const handingOff = selected && inspection?.mode === "agent"
											return h.div.attrs(sx(styles.section)).children(
												writable &&
													credential.archived_at === null &&
													credential.custody === "held" &&
													target !== undefined &&
													Button(h, { size: "sm", variant: "outline" })
														.ref(CheckTrigger.at(credential.id))
														.attrs({
															"aria-label":
																scope.match === "exact"
																	? `Check connection for ${name}`
																	: `Check an MCP server with ${name}`,
															"aria-expanded": checking ? "true" : "false",
															"aria-controls": checking ? "vault-connection-check" : undefined,
														})
														.on(
															"click",
															Message.Inspect({
																id: credential.id,
																target: inspectTarget,
																mode: "check",
															}),
														)
														.children(
															scope.match === "exact" ? "Check connection" : "Check an MCP server",
														),
												writable &&
													credential.archived_at === null &&
													credential.custody === "held" &&
													target !== undefined &&
													Button(h, { size: "sm", variant: "outline" })
														.ref(AgentTrigger.at(credential.id))
														.attrs({
															"aria-label": `Use ${name} with an Agent`,
															"aria-expanded": handingOff ? "true" : "false",
															"aria-controls": handingOff ? "vault-agent-connection" : undefined,
														})
														.on(
															"click",
															Message.Inspect({
																id: credential.id,
																target: inspectTarget,
																mode: "agent",
															}),
														)
														.children("Use with an Agent"),
												server !== undefined
													? VaultOAuth(h, {
															key: credential.id + ":" + server,
															props: {
																vaultId: vault.id,
																credentialId: credential.id,
																credentialIsOAuth: credential.oauth,
																serverUrl: server,
															},
															onEmit: { ChangedConnection: () => refresh },
														})
													: writable && credential.archived_at === null && credential.oauth
														? VaultApiOAuth(h, {
																key: credential.id,
																props: {
																	vaultId: vault.id,
																	credentialId: credential.id,
																	auth: credential.auth,
																},
															})
														: null,
												VaultCredentialActions(h, {
													key: credential.id,
													props: {
														vaultId: vault.id,
														credential,
														vaultEnded: !writable,
														vaultUpdatedAt: vault.updated_at,
													},
													onEmit: {
														ChangedVault: ({ custody, before }) =>
															Message.Changes({ custody, before }),
														Open: ({ href }) => Message.Navigate({ href }),
													},
												}),
											)
										},
									},
								],
							})
						: null,
					listed === undefined || listed.more._tag === "End"
						? null
						: Button(h, { variant: "ghost", size: "sm", style: styles.standalone })
								.disabled(listed.more._tag === "Loading" || h.queries.credentials.waiting)
								.on("click", Message.LoadMore())
								.children("Load older credentials"),
					writable && !focusedView
						? h.div
								.key("credential-setup")
								.attrs(sx(styles.section, firstCredential && styles.firstCredential))
								.children(
									firstCredential
										? h.div
												.attrs(sx(styles.stack))
												.children(
													h.p.attrs(sx(ui.medium)).children("No credentials in this vault."),
													h.p
														.attrs(sx(ui.hint))
														.children(
															"Connect an MCP server to sign in, or add a credential if you already have a token.",
														),
												)
										: null,
									VaultOAuth(h, {
										key: "connect-server",
										props: setupProps,
										onEmit: { ChangedConnection: () => refresh },
									}),
									h.details
										.key("add-credential")
										.open(credentialForm === "open")
										.on("toggle", ({ open }) => Message.CredentialFormToggled({ open }))
										.children(
											h.summary
												.attrs(
													sx(
														styles.disclosure,
														credentialForm === "open" && styles.disclosureGap,
														ui.medium,
													),
												)
												.children("Add a credential"),
											credentialForm === "unopened"
												? null
												: VaultCredentialForm(h, {
														props: setupProps,
														onEmit: { ChangedVault: () => refresh },
														fallback: (result) =>
															h.p
																.attr("role", "status")
																.children(
																	result._tag === "Failure"
																		? "Could not load the credential form."
																		: "Loading credential form…",
																),
													}),
										),
								)
						: null,
				),
				focusedView
					? null
					: h.section
							.attrs({ "aria-labelledby": "vault-details-title", ...sx(styles.section) })
							.children(
								h.h2
									.attrs({ id: "vault-details-title", ...sx(ui.label) })
									.children("Vault details"),
								DescriptionList(h, [
									...Description(h, "Secrets being stored", [String(vault.custody.storing)]),
									...Description(h, "Secrets held", [String(vault.custody.held)]),
									...Description(h, "Secrets being erased", [String(vault.custody.erasing)]),
									...Description(h, "Created", [timeAgo(vault.created_at)]),
									...Description(h, "Updated", [timeAgo(vault.updated_at)]),
								]),
								h.div.attrs(sx(styles.actions)).children(
									writable && confirming !== "archive"
										? Button(h, { variant: "outline", size: "sm" })
												.ref(ArchiveTrigger)
												.disabled(blocked)
												.on("click", Message.Ask({ action: "archive" }))
												.children("Archive")
										: null,
									confirming === "delete"
										? null
										: Button(h, { variant: "destructive", size: "sm" })
												.ref(DeleteTrigger)
												.disabled(blocked)
												.on("click", Message.Ask({ action: "delete" }))
												.children("Delete"),
								),
								error === null ? null : Callout(h, "error", [error]),
								confirming === null
									? null
									: ConfirmAction(h, {
											id: `vault-${confirming}-description`,
											label: confirming === "archive" ? "Archive vault" : "Delete vault",
											description:
												confirming === "archive"
													? "Archive this vault? Every secret in it is erased and cannot be brought back. Sessions that use the vault lose them too. Its records are kept."
													: "Delete this vault? Every secret in it is erased and cannot be brought back. Sessions that use the vault lose them too.",
											effects: writable
												? [
														VaultUses(h, {
															props: { vaultId: vault.id, credential: false },
															onEmit: { Open: ({ href }) => Message.Navigate({ href }) },
															fallback: (result) =>
																loadingPart(h, result, "Automations that use it"),
														}),
													]
												: [],
											pending: blocked,
											confirm: Message.Confirm(),
											cancel: Message.Cancel(),
										}),
							),
			)
		},
	})
	.pipe(
		Component.provide([
			GetVault.layer,
			GetVaultCredential.layer,
			RefreshSelectedCredential.layer,
			ListVaultCredentials.layer,
			RefreshVault.layer,
			WriteVault.layer,
		]),
	)
