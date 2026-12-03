import { searchToolCatalog } from "@checkfu/integrations/tool-catalog"
import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { MAX_MCP_TOOL_NAME_LENGTH, MAX_MCP_TOOL_POLICIES } from "@checkfu/sdk/Schemas"
import { Button, ButtonLink, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { McpPreview, McpPreviewRequest } from "../../../api/src/Connection/McpPreview.ts"
import { AgentTestAccount } from "../agent-test-setup.ts"
import { toolStyles as styles } from "../agent-styles.ts"
import { ServerDraft } from "../effect-ui/AgentData.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { ListVaultCredentials, RefreshVault } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { mcpConnectors } from "../mcp-connectors.ts"

const MESSAGE = {
	invalid_server: "Enter a public HTTPS MCP server URL.",
	sign_in_required: "Sign in again from the Vault to preview tools with this account.",
	too_large: "This server’s tool catalog is too large to preview.",
	unavailable: "Tools could not be listed with this account. Check the connection and try again.",
} as const
const loadFailure = "Tools could not be listed. Try again."

const decodePreview = Schema.decodeUnknownSync(McpPreview)

const loadMcpPreview = async (input: McpPreviewRequest, signal: AbortSignal) => {
	const response = await fetch("/connections/tools", {
		method: "POST",
		body: new URLSearchParams(input),
		credentials: "same-origin",
		redirect: "error",
		signal,
	})
	if (!response.ok) {
		throw new Error(loadFailure)
	}
	return decodePreview(await response.json())
}

class PreviewTools extends Query.Service<PreviewTools>()("dashboard/PreviewMcpTools", {
	args: McpPreviewRequest,
	success: McpPreview,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((input) =>
		Effect.tryPromise({
			try: (signal) => loadMcpPreview(input, signal),
			catch: () => loadFailure,
		}),
	)
}

class RefreshTools extends Command.Service<RefreshTools>()("dashboard/RefreshMcpPreview", {
	args: McpPreviewRequest,
	invalidates: (args) => [PreviewTools.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({
	Toggle: {},
	Vault: { id: Schema.String },
	Credential: { id: Schema.String },
	Check: {},
	Search: { query: Schema.String },
	Page: { offset: Schema.Int },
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
	const url = new URL(server)
	const preset =
		connector === undefined &&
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

export const AgentMcpPreview = Html.component({
	name: "AgentMcpPreview",
	props: Schema.Struct({ server: ServerDraft, testAccount: Schema.optionalKey(AgentTestAccount) }),
	model: Schema.Struct({
		open: Schema.Boolean,
		vault: Schema.String,
		credential: Schema.String,
		checked: Schema.Boolean,
		search: Schema.String,
		offset: Schema.Int,
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model }) => (model.open ? { kind: "vaults" as const } : undefined),
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ model }) => (model.open && model.vault ? { vaultId: model.vault } : undefined),
			dropPrevious: true,
		},
		preview: {
			query: PreviewTools,
			dropPrevious: true,
			args: ({ model, props }) =>
				model.open && model.checked
					? {
							vault_id: model.vault,
							credential_id: model.credential,
							server_url: props.server.url,
						}
					: undefined,
		},
	},
})
	.make({
		init: () => ({ open: false, vault: "", credential: "", checked: false, search: "", offset: 0 }),
		subscriptions: ({ model }) => [
			model.open && HtmlSubscription.onVisibility((visible) => Message.Visibility({ visible })),
		],
		update: {
			Toggle: ($) => $.evolve({ open: !$.model.open }),
			Vault: ($, { id }) => $.evolve({ vault: id, credential: "", checked: false }),
			Credential: ($, { id }) => $.evolve({ credential: id, checked: false }),
			Check: ($) => {
				const { checked, vault, credential } = $.model
				if (checked) {
					return $.evolve({ offset: 0 }).run(
						RefreshTools.make({
							vault_id: vault,
							credential_id: credential,
							server_url: $.props.server.url,
						}),
					)
				}
				return $.evolve({ checked: true, search: "", offset: 0 })
			},
			Search: ($, { query }) => $.evolve({ search: query.slice(0, 256), offset: 0 }),
			Page: ($, { offset }) => $.evolve({ offset }),
			MoreVaults: ($) => $.loadMore("vaults"),
			MoreCredentials: ($) => $.loadMore("credentials"),
			RetryVaults: ($) => $.run(ReloadWorkspaceItems.make({ kind: "vaults" })),
			RetryCredentials: ($) => $.run(RefreshVault.make({ vaultId: $.model.vault })),
			Visibility: ($, { visible }) => {
				if (!visible) {
					return $.model
				}
				return $.model.vault === ""
					? $.run(ReloadWorkspaceItems.make({ kind: "vaults" }))
					: $.run(RefreshVault.make({ vaultId: $.model.vault }))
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
			const accounts =
				credentials?.items.filter(
					({ archived_at, auth, custody }) =>
						archived_at === null && custody === "held" && matchesBinding(auth.scope, server.url),
				) ?? []
			const chosen = accounts.find(({ id }) => id === model.credential)
			const chosenForTest = chosen !== undefined && testAccount?.credential_id === chosen.id
			const responses = queries.preview
			const preview = valueOf(responses)
			const showResult = model.checked && chosen !== undefined && !responses.waiting
			return h.div.attrs(sx(styles.stack)).children(
				Button(h, { size: "sm", variant: "outline" })
					.attrs(sx(styles.previewToggle))
					.attr("aria-expanded", String(model.open))
					.on("click", Message.Toggle())
					.children("Preview connected tools"),
				testAccount !== undefined &&
					h.div.attrs(sx(styles.toolRule)).children(
						h.p.attrs(sx(ui.controlHint)).children(`Test account · ${testAccount.display_name}`),
						Button(h, { size: "sm", variant: "ghost" })
							.on("click", Message.ChooseTestAccount({ account: null }))
							.children("Remove test account"),
					),
				model.open &&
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
									vaults?.items
										.filter(({ archived }) => !archived)
										.map(({ id, name }) => h.option.key(id).attr("value", id).children(name)),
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
											.children(
												queries.credentials.waiting ? "Loading accounts…" : "Choose an account",
											),
										accounts.map(({ id, display_name }) =>
											h.option
												.key(id)
												.attr("value", id)
												.children(display_name || id),
										),
									),
							]),
						credentials === undefined &&
							errorOf(queries.credentials) !== undefined &&
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.RetryCredentials())
								.children("Retry loading accounts"),
						credentials !== undefined &&
							credentials.more._tag !== "End" &&
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.MoreCredentials())
								.children("Load more accounts"),
						credentials?.more._tag === "End" &&
							accounts.length === 0 &&
							h.p
								.attrs(sx(ui.controlHint))
								.children("This Vault has no connected accounts for this server."),
						vaults !== undefined &&
							ButtonLink(h, setupHref(model.vault, server.url), { size: "sm", variant: "outline" })
								.attrs({ target: "_blank", rel: "noopener" })
								.children(
									model.vault === "" ? "Create a Vault (new tab)" : "Connect an account (new tab)",
								),
						model.vault !== "" &&
							!queries.credentials.waiting &&
							credentials !== undefined &&
							Button(h, { size: "sm", variant: "ghost" })
								.on("click", Message.RetryCredentials())
								.children("Refresh accounts"),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(chosen === undefined || responses.waiting)
							.on("click", Message.Check())
							.children(model.checked ? "Refresh tools" : "List tools"),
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
											display_name: chosen.display_name || chosen.id,
										},
									}),
								)
								.children("Use for test session"),
						model.checked &&
							responses.waiting &&
							h.p.attr("role", "status").children("Listing tools…"),
						showResult &&
							preview?.status === "listed" &&
							ListedTools(h, id, preview.tools, server, model),
						showResult &&
							preview !== undefined &&
							preview.status !== "listed" &&
							h.p
								.attr("role", "status")
								.attrs(sx(ui.controlHint))
								.children(MESSAGE[preview.status]),
						showResult &&
							errorOf(responses) !== undefined &&
							h.p.attr("role", "status").attrs(sx(ui.controlHint)).children(loadFailure),
					),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			ListVaultCredentials.layer,
			RefreshVault.layer,
			PreviewTools.layer,
			RefreshTools.layer,
		]),
	)

function ListedTools(
	h: Html.H<typeof Message.Type>,
	id: string,
	tools: ReadonlyArray<{ readonly name: string; readonly description: string }>,
	server: typeof ServerDraft.Type,
	{ search, offset }: { readonly search: string; readonly offset: number },
) {
	if (tools.length === 0) {
		return h.p.attr("role", "status").children("This account has no tools.")
	}
	const pageSize = 10
	const page = searchToolCatalog(tools, search, { offset, limit: pageSize })
	return h.div.attrs(sx(styles.section, styles.previewResults)).children(
		Field(h, { id: `${id}-search`, label: "Find a tool" }, (attrs) => [
			Input(h)
				.attrs({ ...attrs, maxlength: "256", type: "search" })
				.value(search)
				.on("input", ({ value }) => Message.Search({ query: value })),
		]),
		h.p
			.attr("role", "status")
			.attrs(sx(ui.controlHint))
			.children(
				page.total === 0
					? "No tools match your search."
					: `${page.total} ${page.total === 1 ? "tool" : "tools"}`,
			),
		h.ul.attrs(sx(styles.previewList)).children(
			page.items.map(({ name, description }) => {
				const rule = server.overrides.find((item) => item.name === name)
				const enabled = (rule?.enabled ?? server.defaultEnabled) !== false
				const permission =
					(rule?.policy || server.fallback) === "always_allow" ? "Always run" : "Ask first"
				const canAdd =
					rule === undefined &&
					name.length > 0 &&
					name.length <= MAX_MCP_TOOL_NAME_LENGTH &&
					server.overrides.length < MAX_MCP_TOOL_POLICIES
				return h.li
					.key(name)
					.attrs(sx(styles.previewItem))
					.children(
						h.div.children(
							h.code.attrs(sx(ui.codeSmall)).children(name),
							h.p
								.attrs(sx(ui.controlHint))
								.children(enabled ? `Included · ${permission}` : "Excluded"),
							description !== "" && h.p.attrs(sx(ui.controlHint)).children(description),
						),
						canAdd &&
							Button(h, { size: "sm", variant: "outline" })
								.attr("aria-label", `Add rule for ${name}`)
								.on("click", Message.AddRule({ name }))
								.children("Add rule"),
					)
			}),
		),
		h.div.attrs(sx(styles.row)).children(
			offset > 0 &&
				Button(h, { size: "sm", variant: "ghost" })
					.on("click", Message.Page({ offset: Math.max(0, offset - pageSize) }))
					.children("Previous tools"),
			page.nextOffset !== null &&
				Button(h, { size: "sm", variant: "ghost" })
					.on("click", Message.Page({ offset: page.nextOffset }))
					.children("Next tools"),
		),
	)
}
