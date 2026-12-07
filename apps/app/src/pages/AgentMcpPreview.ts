import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { McpServerUrl } from "@checkfu/sdk/Schemas"
import { Button, ButtonLink, Field, Select } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { Schema } from "effect"
import { ReloadAgentConnection, ResolveAgentConnection } from "../agent-connection.ts"
import { AgentTestAccount, agentTestAccountLabel } from "../agent-test-setup.ts"
import { toolFormStyles } from "../agent-styles.ts"
import { toolStyles as styles } from "../agent-tool-styles.ts"
import { ServerDraft } from "../effect-ui/AgentData.ts"
import { hrefWith, vaultCredentialPath } from "../effect-ui/Navigation.ts"
import { ListVaultCredentials, RefreshVault } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { mcpConnectors } from "../mcp-connectors.ts"
import { distinctOptionLabels } from "../option-labels.ts"
import { ConnectionCheck } from "./ConnectionCheck.ts"

const Access = Schema.Literals(["vault", "public"])
const isAccess = Schema.is(Access)
const isServerUrl = Schema.is(McpServerUrl)

const Message = UiSchema.TaggedEnum({
	Toggle: {},
	Access: { access: Access },
	Vault: { id: Schema.String },
	Credential: { id: Schema.String },
	MoreVaults: {},
	MoreCredentials: {},
	RetryVaults: {},
	RetryCredentials: {},
	Visibility: { visible: Schema.Boolean },
	AddRule: { name: Schema.String },
	ChooseTestAccount: { account: Schema.NullOr(AgentTestAccount) },
})
const Events = UiSchema.TaggedEnum({
	Rule: { name: Schema.String },
	TestAccount: { account: Schema.NullOr(AgentTestAccount) },
})

const setupHref = (vault: string, server: string) => {
	const connector = mcpConnectors.find(([, entry]) => entry.mcp.url === server)?.[0]
	const url = URL.canParse(server) ? new URL(server) : undefined
	const preset =
		connector === undefined &&
		url !== undefined &&
		url.protocol === "https:" &&
		url.username === "" &&
		url.password === "" &&
		url.search === "" &&
		url.hash === ""
			? url.href
			: undefined
	return hrefWith(vault === "" ? "/vaults/new" : `/vaults/${encodeURIComponent(vault)}`, {
		connector,
		server: preset,
	})
}

const selectedTestConnection = (
	{ vault, credential }: { readonly vault: string; readonly credential: string },
	account: typeof AgentTestAccount.Type | undefined,
) =>
	account?.vault_id === vault && account.credential_id === credential
		? {
				vault_id: vault,
				credential_id: credential,
				server_url: account.server_url,
				context: "preview" as const,
			}
		: undefined

const refreshAccounts = (
	model: { readonly vault: string; readonly credential: string },
	account: typeof AgentTestAccount.Type | undefined,
) => {
	const reviewed = selectedTestConnection(model, account)
	return [
		RefreshVault.make({ vaultId: model.vault }),
		...(reviewed === undefined ? [] : [ReloadAgentConnection.make(reviewed)]),
	]
}

export const AgentMcpPreview = Html.component({
	name: "AgentMcpPreview",
	props: Schema.Struct({ server: ServerDraft, testAccount: Schema.optionalKey(AgentTestAccount) }),
	model: Schema.Struct({
		open: Schema.Boolean,
		vault: Schema.String,
		credential: Schema.String,
		access: Access,
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model }) =>
				model.open && model.access === "vault" ? { kind: "vaults" as const } : undefined,
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ model }) =>
				model.open && model.access === "vault" && model.vault
					? { vaultId: model.vault }
					: undefined,
			dropPrevious: true,
		},
		reviewed: {
			query: ResolveAgentConnection,
			args: ({ model, props }) =>
				model.open && model.access === "vault"
					? selectedTestConnection(model, props.testAccount)
					: undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props: { testAccount } }) => ({
			open: false,
			vault: testAccount?.vault_id ?? "",
			credential: testAccount?.credential_id ?? "",
			access: "vault" as const,
		}),
		subscriptions: ({ model }) => [
			model.open && HtmlSubscription.onVisibility((visible) => Message.Visibility({ visible })),
		],
		update: {
			Toggle: ($) => $.evolve({ open: !$.model.open }),
			Access: ($, { access }) => $.evolve({ access }),
			Vault: ($, { id }) => $.evolve({ vault: id, credential: "" }),
			Credential: ($, { id }) => $.evolve({ credential: id }),
			MoreVaults: ($) => $.loadMore("vaults"),
			MoreCredentials: ($) => $.loadMore("credentials"),
			RetryVaults: ($) => $.run(ReloadWorkspaceItems.make({ kind: "vaults" })),
			RetryCredentials: ($) => $.run(...refreshAccounts($.model, $.props.testAccount)),
			Visibility: ($, { visible }) => {
				if (!visible || $.model.access === "public") {
					return $.model
				}
				return $.model.vault === ""
					? $.run(ReloadWorkspaceItems.make({ kind: "vaults" }))
					: $.run(...refreshAccounts($.model, $.props.testAccount))
			},
			AddRule: ($, { name }) => $.emit(Events.Rule({ name })),
			ChooseTestAccount: ($, { account }) => $.emit(Events.TestAccount({ account })),
		},
		view: (h, model) => {
			const { queries } = h
			const { server, testAccount } = h.props
			const id = `agent-server-${server.row}-preview`
			const vaults = valueOf(queries.vaults)
			const credentials = valueOf(queries.credentials)
			const reviewing = selectedTestConnection(model, testAccount) !== undefined
			const reviewed = reviewing ? valueOf(queries.reviewed) : undefined
			const vaultChoices = (vaults?.items ?? [])
				.filter(({ archived }) => !archived)
				.map(({ id, name }) => ({ id, text: name }))
			if (
				reviewing &&
				testAccount !== undefined &&
				!vaultChoices.some(({ id }) => id === model.vault)
			) {
				vaultChoices.push({ id: model.vault, text: reviewed?.vault_name ?? testAccount.vault_name })
			}
			const vaultLabel = distinctOptionLabels(vaultChoices)
			const activeVault = vaultChoices.find(({ id }) => id === model.vault)
			const vaultName = activeVault === undefined ? shortId(model.vault) : vaultLabel(activeVault)
			const accounts = (credentials?.items ?? [])
				.filter(
					({ archived_at, auth, custody }) =>
						archived_at === null && custody === "held" && matchesBinding(auth.scope, server.url),
				)
				.map(({ id, display_name }) => ({ id, text: display_name || shortId(id) }))
			if (reviewed && !accounts.some(({ id }) => id === reviewed.credential_id)) {
				accounts.push({ id: reviewed.credential_id, text: reviewed.display_name })
			}
			const accountLabel = distinctOptionLabels(accounts)
			const chosen =
				reviewing && !reviewed ? undefined : accounts.find(({ id }) => id === model.credential)
			const reviewError = reviewing && errorOf(queries.reviewed) !== undefined
			const loadingAccounts = queries.credentials.waiting || queries.reviewed.waiting
			const chosenForTest = chosen !== undefined && testAccount?.credential_id === chosen.id
			const connection = !isServerUrl(server.url)
				? undefined
				: model.access === "public"
					? { access: "public" as const, server_url: server.url }
					: chosen === undefined
						? undefined
						: { vault_id: model.vault, credential_id: chosen.id, server_url: server.url }
			return h.div.attrs(sx(styles.stack)).children(
				Button(h, { size: "sm", variant: "outline" })
					.attrs(sx(styles.previewToggle))
					.attr("aria-expanded", model.open ? "true" : "false")
					.on("click", Message.Toggle())
					.children("Preview connected tools"),
				testAccount !== undefined &&
					h.div.attrs(sx(styles.toolRule)).children(
						h.p
							.attrs(sx(ui.controlHint))
							.children(`Test account · ${agentTestAccountLabel(testAccount)}`),
						Button(h, { size: "sm", variant: "ghost" })
							.on("click", Message.ChooseTestAccount({ account: null }))
							.children("Remove test account"),
					),
				model.open &&
					h.div.attrs(sx(toolFormStyles.section)).children(
						Field(h, { id: `${id}-access-mode`, label: "Connection access" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value(model.access)
								.on("change", ({ value }) =>
									isAccess(value) ? Message.Access({ access: value }) : undefined,
								)
								.children(
									h.option.attr("value", "vault").children("Vault account"),
									h.option.attr("value", "public").children("Public endpoint"),
								),
						]),
						model.access === "vault" &&
							h.div.attrs(sx(styles.toolRule)).children(
								Field(h, { id: `${id}-vault`, label: "Preview Vault" }, (attrs) => [
									Select(h)
										.attrs(attrs)
										.value(model.vault)
										.on("change", ({ value }) => Message.Vault({ id: value }))
										.children(
											h.option
												.attr("value", "")
												.children(queries.vaults.waiting ? "Loading Vaults…" : "Choose a Vault"),
											vaultChoices.map((entry) =>
												h.option.key(entry.id).attr("value", entry.id).children(vaultLabel(entry)),
											),
										),
								]),
								vaults === undefined &&
									errorOf(queries.vaults) !== undefined &&
									Button(h, { size: "sm", variant: "outline" })
										.on("click", Message.RetryVaults())
										.children("Retry loading Vaults"),
								vaults !== undefined &&
									vaults.more._tag !== "End" &&
									Button(h, { size: "sm", variant: "outline" })
										.on("click", Message.MoreVaults())
										.children("Load more Vaults"),
								model.vault === "" &&
									vaults !== undefined &&
									Button(h, { size: "sm", variant: "ghost" })
										.on("click", Message.RetryVaults())
										.children("Refresh Vaults"),
								model.vault !== "" &&
									Field(h, { id: `${id}-credential`, label: "Preview account" }, (attrs) => [
										Select(h)
											.attrs(attrs)
											.value(model.credential)
											.on("change", ({ value }) => Message.Credential({ id: value }))
											.children(
												h.option
													.attr("value", "")
													.children(loadingAccounts ? "Loading accounts…" : "Choose an account"),
												accounts.map((entry) =>
													h.option
														.key(entry.id)
														.attr("value", entry.id)
														.children(accountLabel(entry)),
												),
											),
									]),
								((credentials === undefined && errorOf(queries.credentials) !== undefined) ||
									reviewError) &&
									Button(h, { size: "sm", variant: "outline" })
										.on("click", Message.RetryCredentials())
										.children("Retry loading accounts"),
								credentials !== undefined &&
									credentials.more._tag !== "End" &&
									Button(h, { size: "sm", variant: "outline" })
										.on("click", Message.MoreCredentials())
										.children("Load more accounts"),
								!loadingAccounts &&
									credentials?.more._tag === "End" &&
									accounts.length === 0 &&
									h.p
										.attrs(sx(ui.controlHint))
										.children("This Vault has no connected accounts for this server."),
								reviewed === null &&
									h.p
										.attrs(sx(ui.controlHint))
										.children("The test account is no longer available for this server."),
								vaults !== undefined &&
									ButtonLink(h, setupHref(model.vault, server.url), {
										size: "sm",
										variant: "outline",
									})
										.attrs({ target: "_blank", rel: "noopener" })
										.children(
											model.vault === ""
												? "Create a Vault (new tab)"
												: "Connect an account (new tab)",
										),
								model.vault !== "" &&
									!loadingAccounts &&
									!reviewError &&
									credentials !== undefined &&
									Button(h, { size: "sm", variant: "ghost" })
										.on("click", Message.RetryCredentials())
										.children("Refresh accounts"),
								chosen !== undefined &&
									!chosenForTest &&
									Button(h, { size: "sm", variant: "outline" })
										.on(
											"click",
											Message.ChooseTestAccount({
												account: {
													server_url: server.url,
													vault_id: model.vault,
													credential_id: chosen.id,
													vault_name: vaultName,
													display_name: accountLabel(chosen),
												},
											}),
										)
										.children("Use for test session"),
							),
						connection === undefined
							? Button(h, { size: "sm", variant: "outline" }).disabled(true).children("List tools")
							: ConnectionCheck(h, {
									key: JSON.stringify(connection),
									props: {
										id,
										connection,
										server,
										label:
											"access" in connection
												? "Public endpoint"
												: `${vaultName} · ${chosen === undefined ? shortId(model.credential) : accountLabel(chosen)}`,
										...("access" in connection
											? {}
											: {
													reconnectHref: vaultCredentialPath(model.vault, model.credential),
												}),
									},
									onEmit: { Selected: ({ name }) => Message.AddRule({ name }) },
								}),
					),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			ListVaultCredentials.layer,
			ResolveAgentConnection.layer,
			ReloadAgentConnection.layer,
			RefreshVault.layer,
		]),
	)
