import { Chip, DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Schema, Stream } from "effect"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ConfirmVaultAction, ReceiptNotice, styles } from "../effect-ui/VaultControls.ts"
import { VaultCredentialActions } from "../effect-ui/VaultCredentialActions.ts"
import { VaultCredentialForm } from "../effect-ui/VaultCredentialForm.ts"
import {
	Checked,
	CheckVaultReceipt,
	credentialErasing,
	Custody,
	GetVault,
	ListVaultCredentials,
	Outcome,
	owedBy,
	Receipt,
	RefreshVault,
	Vault,
	WriteVault,
} from "../effect-ui/VaultData.ts"
import type { Credential } from "../effect-ui/VaultData.ts"
import { VaultOAuth } from "../effect-ui/VaultOAuth.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import { signInSearch } from "../return-to.ts"

const Pending = Schema.Literals(["ArchiveVault", "DeleteVault"])
const DeleteTrigger = Html.ref("VaultDetail.deleteTrigger", "button")
const Watch = Schema.Struct({ before: Schema.String, receipts: Schema.Int })
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Observed: { signedOut: Schema.Boolean },
	Refresh: {},
	Changes: { custody: Schema.NullOr(Custody), before: Schema.String },
	LoadMore: {},
	Archive: {},
	AskDelete: {},
	CancelDelete: {},
	Delete: {},
	Written: { result: Outcome },
	Check: {},
	Checked: { result: Checked },
})
type Message = typeof Message.Type

const lifecycle = <M>(h: Html.H<M>, archived: string | null) =>
	archived === null ? Chip(h, "Active", "green") : Chip(h, "Archived", "gray")
const custodyTone = { storing: "yellow", held: "green", erasing: "yellow", erased: "gray" } as const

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

const sendRule = ({ auth: { send } }: Credential) =>
	send.type === "header"
		? `${send.name}: ${send.value}`
		: `Basic auth, user ${send.username === "" ? "(empty)" : send.username}`

export const VaultDetail = Html.component({
	name: "VaultDetail",
	props: Schema.Struct({
		vaultId: Schema.String,
		connector: Schema.optionalKey(Schema.String),
		server: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		watch: Schema.NullOr(Watch),
		before: Schema.String,
		pending: Schema.NullOr(Pending),
		receipt: Schema.NullOr(Receipt),
		confirming: Schema.Boolean,
		removed: Schema.NullOr(Vault),
		error: Schema.NullOr(Schema.String),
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
			args: ({ model, props }) => (model.removed === null ? { vaultId: props.vaultId } : undefined),
			restore: false,
			onChange: (result) => Message.Observed({ signedOut: errorOf(result)?.signedOut === true }),
		},
	},
})
	.make({
		init: () => ({
			watch: null,
			before: "",
			pending: null,
			receipt: null,
			confirming: false,
			removed: null,
			error: null,
		}),
		subscriptions: ({ model, queries }) => {
			const vault = valueOf(queries.vault)
			const rows = valueOf(queries.credentials)?.items ?? []
			return [
				model.removed === null &&
					(tracksErasure(vault, model.watch) ||
						rows.some((credential) =>
							credentialErasing(credential, vault !== undefined && vault.archived_at !== null),
						)) &&
					Subscription.make(
						"vault-erasure",
						Stream.tick("2 seconds").pipe(Stream.as(Message.Refresh())),
					),
			]
		},
		update: ($, message) => {
			const vault = valueOf($.queries.vault)
			const { vaultId } = $.props
			const { watch, before, pending, receipt, confirming, removed } = $.model
			const refresh = RefreshVault.make({ vaultId })
			const write = (action: typeof Pending.Type) =>
				WriteVault.make({ vaultId, action: { _tag: action } }).pipe(
					Command.map((result) => Message.Written({ result })),
				)
			switch (message._tag) {
				case "Navigate":
					return $.run(Navigate.make({ href: message.href }))
				case "Observed":
					if (removed !== null) {
						return $.model
					}
					if (message.signedOut) {
						return $.run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(`/vaults/${encodeURIComponent(vaultId)}`)),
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
				case "Archive":
					return vault === undefined ||
						vault.archived_at !== null ||
						pending !== null ||
						receipt !== null
						? $.model
						: $.evolve({ pending: "ArchiveVault", error: null, before: vault.updated_at }).run(
								write("ArchiveVault"),
							)
				case "AskDelete":
					return pending === null && receipt === null ? $.evolve({ confirming: true }) : $.model
				case "CancelDelete":
					return pending !== null || receipt !== null || !confirming
						? $.model
						: $.evolve({ confirming: false }).run(
								HtmlCommand.focus(DeleteTrigger, () => Component.noop),
							)
				case "Delete":
					return vault === undefined || !confirming || pending !== null || receipt !== null
						? $.model
						: $.evolve({ pending: "DeleteVault", error: null }).run(write("DeleteVault"))
				case "Written": {
					const { result } = message
					switch (result._tag) {
						case "DeletedVault":
							return result.erasing && vault !== undefined
								? $.evolve({ removed: vault, pending: null })
								: $.run(Navigate.make({ href: "/vaults" }))
						case "Completed":
							return $.evolve({
								pending: null,
								watch: result.custody === "erasing" ? withErasure(watch, before, 0) : watch,
							}).run(refresh)
						case "Waiting":
							return $.evolve({ receipt: result.receipt, pending: null })
						case "Failed":
							return $.evolve({
								pending: null,
								error: result.signedOut ? null : result.message,
							}).run(refresh)
						default:
							return $.model
					}
				}
				case "Check":
					return receipt === null
						? $.model
						: $.run(
								CheckVaultReceipt.make({ vaultId, receipt }).pipe(
									Command.map((result) => Message.Checked({ result })),
								),
							)
				case "Checked":
					if (receipt === null) {
						return $.model
					}
					return message.result._tag === "ReceiptWaiting"
						? $.evolve({ receipt: { ...receipt, signedOut: message.result.signedOut } })
						: $.evolve({
								receipt: null,
								watch: message.result.custody === "erasing" ? withErasure(watch, before, 0) : watch,
							}).run(refresh)
			}
		},
		view: (h, { pending, receipt, confirming, watch, removed, error }) => {
			const vault = removed ?? valueOf(h.queries.vault)
			const readError = errorOf(h.queries.vault)
			const listed = valueOf(h.queries.credentials)
			const listError =
				errorOf(h.queries.credentials) ??
				(listed?.more._tag === "Failed" ? listed.more.error : undefined)
			const vaultsPath = hrefWith("/vaults", { connector: h.props.connector })
			const toVaults = Message.Navigate({ href: vaultsPath })
			const breadcrumb = [routeLink(h, vaultsPath, toVaults).children("Vaults")]
			if (vault === undefined) {
				return readError === undefined
					? h.p.attr("role", "status").children("Loading vault…")
					: Callout(h, "error", [
							readError.message,
							" ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", Message.Refresh())
								.children("Try again"),
						])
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
			const connector = mcpConnector(h.props.connector)
			const blocked = pending !== null || receipt !== null
			const owed = outstanding(vault, watch)
			const refresh = Message.Refresh()
			const setupProps = {
				vaultId: vault.id,
				...(h.props.connector === undefined ? {} : { initialConnector: h.props.connector }),
				...(h.props.server === undefined ? {} : { initialServer: h.props.server }),
			}
			return h.div.attrs(sx(styles.root)).children(
				receipt === null
					? null
					: ReceiptNotice(h, receipt, h.isRunning(CheckVaultReceipt), Message.Check()),
				PageHeader(h, {
					title: vault.display_name,
					id: vault.id,
					breadcrumb,
					accessory: [lifecycle(h, vault.archived_at)],
					actions: [
						writable
							? Button(h, { variant: "outline", size: "sm" })
									.disabled(blocked)
									.on("click", Message.Archive())
									.children("Archive")
							: null,
						confirming
							? null
							: Button(h, { variant: "destructive", size: "sm" })
									.ref(DeleteTrigger)
									.disabled(blocked)
									.on("click", Message.AskDelete())
									.children("Delete"),
					],
				}),
				confirming
					? ConfirmVaultAction(h, {
							id: "vault-delete-description",
							label: "Delete vault",
							description:
								"Delete this vault? Every credential in it is erased. This cannot be undone.",
							pending: blocked,
							confirm: Message.Delete(),
							cancel: Message.CancelDelete(),
						})
					: null,
				error === null ? null : Callout(h, "error", [error]),
				owed === 0
					? null
					: Callout(h, "info", [
							owed === 1
								? "1 secret is still being erased."
								: `${owed} secrets are still being erased.`,
							" Erasure continues in the background. New requests using these credentials are refused.",
						]),
				DescriptionList(h, [
					...Description(h, "Secrets being stored", [String(vault.custody.storing)]),
					...Description(h, "Secrets held", [String(vault.custody.held)]),
					...Description(h, "Secrets being erased", [String(vault.custody.erasing)]),
					...Description(h, "Created", [timeAgo(vault.created_at)]),
					...Description(h, "Updated", [timeAgo(vault.updated_at)]),
				]),
				h.section.attrs({ id: "vault-credentials", ...sx(styles.section) }).children(
					h.h2.attrs(sx(ui.label)).children("Credentials"),
					connector === undefined || !writable
						? null
						: h.p.attrs(sx(ui.hint)).children(
								`Save the ${connector.name} connection here. Then add the same MCP server in `,
								routeLink(h, "/agents", Message.Navigate({ href: "/agents" }))
									.attrs(sx(ui.link))
									.children("the agent’s settings"),
								", and select this vault when starting its session or configuring its automation.",
							),
					listError === undefined ? null : Callout(h, "error", [listError.message]),
					listed === undefined
						? listError === undefined
							? h.p.attr("role", "status").children("Loading credentials…")
							: null
						: DataTable(h, {
								rows: listed.items,
								rowKey: (row) => row.id,
								empty: "No credentials in this vault.",
								columns: [
									{
										key: "name",
										heading: "Name",
										cell: (row) => row.display_name ?? shortId(row.id),
									},
									{
										key: "server",
										heading: "Sent to",
										style: ui.codeSmall,
										cell: (row) =>
											h.div.attrs(sx(styles.stack)).children(
												row.auth.scope.targets.map((target) => h.div.key(target).children(target)),
												h.div.attrs(sx(ui.muted)).children(sendRule(row)),
											),
									},
									{
										key: "status",
										heading: "Status",
										cell: (row) => lifecycle(h, row.archived_at),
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
											return h.div.attrs(sx(styles.section)).children(
												server === undefined
													? null
													: VaultOAuth(h, {
															key: credential.id + ":" + server,
															props: {
																vaultId: vault.id,
																credentialId: credential.id,
																serverUrl: server,
															},
															onEmit: { ChangedConnection: () => refresh },
														}),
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
													},
												}),
											)
										},
									},
								],
							}),
					listed === undefined || listed.more._tag === "End"
						? null
						: Button(h, { variant: "ghost", size: "sm", style: styles.standalone })
								.disabled(listed.more._tag === "Loading" || h.queries.credentials.waiting)
								.on("click", Message.LoadMore())
								.children("Load older credentials"),
					writable
						? VaultOAuth(h, {
								props: setupProps,
								onEmit: { ChangedConnection: () => refresh },
							})
						: null,
					writable
						? VaultCredentialForm(h, {
								props: setupProps,
								onEmit: { ChangedVault: () => refresh },
							})
						: null,
				),
			)
		},
	})
	.pipe(
		Component.provide([
			GetVault.layer,
			ListVaultCredentials.layer,
			RefreshVault.layer,
			WriteVault.layer,
			CheckVaultReceipt.layer,
		]),
	)
