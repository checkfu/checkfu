import { matchVaultCredentials, configuredToolPermission } from "@checkfu/domain/Mcp"
import { MAX_MACHINE_CREDENTIALS, MAX_SESSION_VAULTS } from "@checkfu/sdk/Limits"
import { Button, ButtonLink, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { font, space } from "@checkfu/ui/tokens.stylex"
import { Html, HtmlSubscription } from "effect/ui/html"
import { UiSchema } from "effect/ui"
import { Schema } from "effect"
import * as stylex from "@stylexjs/stylex"
import { DEFAULT_MCP_PERMISSION } from "../default-mcp-permission.ts"
import { Agent } from "../effect-ui/AgentReads.ts"
import { CredentialChecks, Server, VaultOptions } from "../effect-ui/WorkspaceCredentials.ts"
import type { Credential, VaultName } from "../effect-ui/WorkspaceCredentials.ts"
import { Workspace } from "../effect-ui/WorkspaceData.ts"
import { credentialsFor } from "../effect-ui/workspace-bindings.ts"
import { mcpAccountSetupHref } from "../mcp-account-setup.ts"
import { distinctOptionLabels } from "../option-labels.ts"
import type { ReviewTools } from "./WorkspaceCredentialFields.ts"
import { machineChoices, workspaceMachine } from "./workspace-machine.ts"

const styles = stylex.create({
	fields: { minWidth: 0, display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", alignItems: "center", gap: space.md, fontSize: font.control },
	setupActions: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	setup: { display: "grid", gap: space.sm },
	machineBody: { paddingLeft: space.xxl },
})

const labelOf = (credential: Credential, vaults: ReadonlyArray<VaultName>) =>
	[
		credential.display_name ?? "Credential",
		vaults.find(({ id }) => id === credential.vault_id)?.name ?? shortId(credential.vault_id),
		shortId(credential.id),
	].join(" · ")

const SetupKind = Schema.Literals(["vaults", "accounts"])
type SetupKind = typeof SetupKind.Type

interface CredentialControls<M> {
	readonly change: (workspace: Workspace) => M
	readonly retry: M
	readonly retryVaults: M
	readonly moreVaults: M
	readonly openSetup: (kind: SetupKind) => M
}

const permissionLabel = (permission: ReturnType<typeof configuredToolPermission>) =>
	permission === "allow"
		? "Always run"
		: permission === "ask"
			? "Ask first"
			: permission === "read_only"
				? "Run reads, ask before changes"
				: "Disabled"

function toolPermissions<M>(h: Html.H<M>, server: Server, tools: ReviewTools) {
	const toolset = tools?.find((tool) =>
		tool.type === "mcp_toolset"
			? server.type === "url" && tool.mcp_server_name === server.name
			: tool.type === "openapi_toolset" && server.type === "openapi" && tool.name === server.name,
	)
	const configured = toolset?.type === "custom" ? undefined : toolset
	const defaults = configured?.default_config
	const fallback =
		tools === null
			? null
			: server.type === "openapi" &&
				  defaults?.enabled !== false &&
				  defaults?.permission_policy === undefined
				? "read_only"
				: configuredToolPermission(
						defaults === undefined ? undefined : { default_config: defaults },
						"",
					)
	const standard = tools !== null && fallback === "ask" && defaults?.permission_policy === undefined
	const rules = (configured?.configs ?? []).flatMap(({ name, permission_policy }) => {
		const permission = configuredToolPermission(configured, name)
		return permission === fallback && !(standard && permission_policy !== undefined)
			? []
			: [h.li.key(name).children(`${name} · ${permissionLabel(permission)}`)]
	})
	return h.div
		.attrs(sx(ui.controlHint))
		.children(
			h.p.children(
				`${rules.length === 0 ? "Tools" : "Other tools"} · ${standard ? DEFAULT_MCP_PERMISSION : permissionLabel(fallback)}`,
			),
			rules.length === 0
				? null
				: h.details.children(h.summary.children("Tool permission rules"), h.ul.children(rules)),
		)
}

function accountSetup<M>(
	h: Html.H<M>,
	server: Server,
	selected: ReadonlyArray<VaultName>,
	available: VaultOptions,
	vaultLabel: (entry: { readonly id: string; readonly text: string }) => string,
	controls: CredentialControls<M>,
) {
	const [vault] = selected
	const setupLink = (id: string | undefined, label: string, kind: SetupKind) =>
		ButtonLink(h, mcpAccountSetupHref(id, server.url), { size: "sm", variant: "outline" })
			.attrs({ target: "_blank", rel: "noopener" })
			.on("click", controls.openSetup(kind))
			.children(label)
	const refresh = (kind: SetupKind, action: M) =>
		Button(h, { size: "sm", variant: "ghost" })
			.attr("aria-label", `Refresh ${kind} for ${server.name}`)
			.on("click", action)
			.children(kind === "accounts" ? "Refresh accounts" : "Refresh Vaults")
	if (vault === undefined) {
		if (available.waiting || available.error !== undefined) {
			return null
		}
		if (available.items.length > 0 || available.more) {
			return h.p
				.attrs(sx(ui.controlHint))
				.children("If this server needs an account, select a Vault above.")
		}
		return h.div
			.attrs(sx(styles.setup))
			.children(
				h.p
					.attrs(sx(ui.controlHint))
					.children("If this server needs an account, create a Vault, then select it here."),
				h.div
					.attrs(sx(styles.setupActions))
					.children(
						setupLink(undefined, "Create a Vault (new tab)", "vaults"),
						refresh("vaults", controls.retryVaults),
					),
			)
	}
	return h.div
		.attrs(sx(styles.setup))
		.children(
			h.p
				.attrs(sx(ui.controlHint))
				.children(
					"No matching account in the selected Vaults. If the server needs one, connect it in a new tab and return here.",
				),
			h.div
				.attrs(sx(styles.setupActions))
				.children(
					selected.length === 1
						? setupLink(vault.id, "Connect an account (new tab)", "accounts")
						: h.details.children(
								h.summary.children("Connect an account"),
								h.ul
									.attrs(sx(styles.setup))
									.children(
										selected.map(({ id, name }) =>
											h.li
												.key(id)
												.children(
													setupLink(
														id,
														`Connect in ${vaultLabel({ id, text: name })} (new tab)`,
														"accounts",
													),
												),
										),
									),
							),
					refresh("accounts", controls.retry),
				),
		)
}

function credentialOptions<M>(
	h: Html.H<M>,
	workspace: Workspace,
	servers: ReadonlyArray<Server>,
	tools: ReviewTools | undefined,
	vaultOptions: VaultOptions,
	checks: CredentialChecks,
	checking: boolean,
	controls: CredentialControls<M>,
	error?: { readonly server: string; readonly message: string },
) {
	const vaults = [
		...new Map(
			[...vaultOptions.items, ...checks.vaults].map((vault) => [vault.id, vault]),
		).values(),
	].filter(({ id }) => !checks.goneVaults.includes(id))
	const vaultLabel = distinctOptionLabels(vaults.map(({ id, name }) => ({ id, text: name })))
	const selected = workspace.vaultIds
	const selectedVaults = vaults.filter(({ id }) => selected.includes(id))
	const claims = new Map(
		selected.map((id) => [
			id,
			checks.items.flatMap(({ id: credential_id, vault_id, scope }) => {
				const target = scope.targets[0]
				return vault_id === id && scope.match === "exact" && target !== undefined
					? [{ credential_id, mcp_server_url: target }]
					: []
			}),
		]),
	)
	const vaultsChecked =
		!checking &&
		checks.goneVaults.length === 0 &&
		checks.failedVaults.length === 0 &&
		checks.failedLists.length === 0
	const full = selected.length >= MAX_SESSION_VAULTS
	const setVault = (id: string, checked: boolean) =>
		controls.change({
			...workspace,
			vaultIds: checked
				? [...new Set([...selected, id])]
				: selected.filter((entry) => entry !== id),
		})
	const retry = Button(h, { size: "sm", variant: "ghost" })
		.on("click", controls.retry)
		.children("Try again")
	return h.div.attrs(sx(styles.fields)).children(
		servers.length === 0 && !workspace.forMachine && workspace.vaultIds.length === 0
			? null
			: h.fieldset.attrs(sx(styles.fields)).children(
					h.legend.attrs(sx(ui.label)).children("Vaults"),
					servers.some(({ type }) => type !== "openapi")
						? h.p
								.attrs(sx(ui.controlHint))
								.children(
									"Each MCP server uses the one credential stored for its URL in these vaults.",
								)
						: null,
					servers.some(({ type }) => type === "openapi")
						? h.p
								.attrs(sx(ui.controlHint))
								.children(
									"Each OpenAPI toolset uses a matching prefix credential from the chosen vaults. If several match, choose one.",
								)
						: null,
					checks.goneVaults.map((id) =>
						h.div
							.key(id)
							.attrs(sx(styles.row))
							.children(
								h.span.attrs(sx(ui.error)).children(`Vault ${shortId(id)} is no longer available.`),
								Button(h, { size: "sm", variant: "ghost" })
									.on("click", setVault(id, false))
									.children("Remove"),
							),
					),
					checks.failedVaults.map((id) =>
						h.div
							.key(`failed:${id}`)
							.attrs(sx(styles.row))
							.children(
								h.span.attrs(sx(ui.error)).children(`Vault ${shortId(id)} could not be checked.`),
								retry,
								Button(h, { size: "sm", variant: "ghost" })
									.on("click", setVault(id, false))
									.children("Remove"),
							),
					),
					checks.failedLists.map((id) =>
						h.div
							.key(`list:${id}`)
							.attrs(sx(styles.row))
							.children(
								h.span
									.attrs(sx(ui.error))
									.children(`The credentials in vault ${shortId(id)} could not be loaded.`),
								retry,
							),
					),
					vaultOptions.error === undefined
						? null
						: Callout(h, "error", [
								`The vaults could not be loaded: ${vaultOptions.error} `,
								Button(h, { size: "sm", variant: "ghost" })
									.on("click", controls.retryVaults)
									.children("Try again"),
							]),
					vaultOptions.waiting && vaults.length === 0
						? h.p.attrs(sx(ui.controlHint)).children("Loading vaults…")
						: vaults.length === 0 && !vaultOptions.more && vaultOptions.error === undefined
							? h.p.attrs(sx(ui.controlHint)).children("No active vaults.")
							: null,
					vaults.map(({ id, name }) =>
						h.label
							.key(id)
							.attrs(sx(styles.row))
							.children(
								h.input
									.attr("type", "checkbox")
									.checked(selected.includes(id))
									.disabled(full && !selected.includes(id))
									.on("change", ({ checked }) => setVault(id, checked)),
								vaultLabel({ id, text: name }),
							),
					),
					full
						? h.p
								.attrs(sx(ui.controlHint))
								.children(
									`A session takes at most ${MAX_SESSION_VAULTS} vaults. Remove one to add another.`,
								)
						: null,
					vaultOptions.more
						? h.div.attrs(sx(styles.row)).children(
								vaultOptions.moreError === undefined
									? null
									: h.span
											.attrs(sx(ui.error))
											.children(`More vaults could not be loaded: ${vaultOptions.moreError}`),
								Button(h, { variant: "ghost", size: "sm" })
									.disabled(vaultOptions.waiting)
									.on("click", controls.moreVaults)
									.children(
										vaultOptions.moreError === undefined ? "Load more vaults" : "Try again",
									),
							)
						: null,
				),
		servers.map((server) => {
			const options = credentialsFor(server, checks.items)
			const chosen = workspace.explicit[server.name]?.credential_id
			const unset = chosen !== undefined && !options.some(({ id }) => id === chosen)
			const gone = checks.goneServers.includes(server.name)
			const failed = checks.failedServers.includes(server.name)
			const matches =
				chosen !== undefined || !vaultsChecked
					? undefined
					: server.type === "url"
						? matchVaultCredentials(claims, server.url)
						: new Map(
								options
									.filter(({ vault_id }) => selected.includes(vault_id))
									.map(({ id, vault_id }) => [id, vault_id]),
							)
			const matched =
				matches?.size === 1
					? options.find(({ id, vault_id }) => matches.get(id) === vault_id)
					: undefined
			const change = (id: string) => {
				const entry = options.find((option) => option.id === id)
				const { [server.name]: _previous, ...rest } = workspace.explicit
				return controls.change({
					...workspace,
					explicit:
						entry === undefined
							? rest
							: {
									...rest,
									[server.name]: { credential_id: entry.id, vault_id: entry.vault_id },
								},
				})
			}
			return h.div
				.key(server.name)
				.attrs({ role: "group", "aria-label": `Access for ${server.name}`, ...sx(styles.fields) })
				.children(
					Field(
						h,
						{
							id: `workspace-server-${server.name}`,
							label: `Credential for ${server.name}`,
							description: server.url,
						},
						(attrs) => [
							Select(h)
								.attrs(attrs)
								.value(chosen ?? "")
								.on("change", ({ value }) => change(value))
								.children(
									h.option.attr("value", "").children("Match from the chosen vaults"),
									unset
										? h.option
												.attrs({ value: chosen, disabled: gone || failed ? "" : undefined })
												.children(
													`${gone ? "Unavailable credential" : "Saved credential"} ${shortId(chosen)}`,
												)
										: null,
									options.map((entry) =>
										h.option.key(entry.id).attr("value", entry.id).children(labelOf(entry, vaults)),
									),
								),
						],
					),
					matched === undefined
						? null
						: h.p
								.attrs({ role: "status", ...sx(ui.controlHint) })
								.children(`Matching account · ${labelOf(matched, vaults)}`),
					matches !== undefined && matches.size > 1
						? Callout(h, "info", [
								"More than one account matches this server. Choose an account above.",
							])
						: null,
					server.type === "url" && vaultsChecked && chosen === undefined && options.length === 0
						? accountSetup(h, server, selectedVaults, vaultOptions, vaultLabel, controls)
						: null,
					tools === undefined ? null : toolPermissions(h, server, tools),
					server.type !== "openapi" &&
						chosen === undefined &&
						options.length > 0 &&
						options.every(({ scope }) => scope.match === "prefix")
						? Callout(h, "info", [
								options.length === 1
									? "An API token in the chosen vaults matches this server."
									: "API tokens in the chosen vaults match this server.",
								" API tokens are never matched automatically. Choose one above to use it.",
							])
						: null,
					gone || failed
						? Callout(h, "error", [
								`The selected credential for ${server.name} ${gone ? "is no longer available" : "could not be checked"}. `,
								failed ? retry : null,
								Button(h, { size: "sm", variant: "ghost" })
									.on("click", change(""))
									.children("Remove credential"),
							])
						: null,
					error?.server === server.name ? Callout(h, "error", [error.message]) : null,
				)
		}),
		workspace.forMachine
			? machineFields(h, workspace, checks.items, vaults, checking, controls.change)
			: null,
		checking ? h.p.attrs(sx(ui.controlHint)).children("Checking your choices…") : null,
	)
}

const eventFields = {
	Changed: { workspace: Workspace },
	Retry: {},
	RetryVaults: {},
	MoreVaults: {},
}
const Events = UiSchema.TaggedEnum(eventFields)
const Message = UiSchema.TaggedEnum({
	...eventFields,
	SetupOpened: { kind: SetupKind },
	SetupReturned: {},
})

export const WorkspaceCredentialOptions = Html.component({
	name: "WorkspaceCredentialOptions",
	props: Schema.Struct({
		workspace: Workspace,
		servers: Schema.Array(Server),
		tools: Schema.optional(Schema.NullOr(Agent.fields.tools)),
		vaultOptions: VaultOptions,
		checks: CredentialChecks,
		checking: Schema.Boolean,
		error: Schema.optional(Schema.Struct({ server: Schema.String, message: Schema.String })),
	}),
	model: Schema.Struct({ setup: Schema.NullOr(SetupKind) }),
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: () => ({ setup: null }),
	subscriptions: () => [
		HtmlSubscription.onVisibility((visible) => (visible ? Message.SetupReturned() : undefined)),
		HtmlSubscription.onWindow("focus", Message.SetupReturned()),
	],
	update: {
		Changed: ($, { workspace }) => $.emit(Events.Changed({ workspace })),
		Retry: ($) => $.emit(Events.Retry()),
		RetryVaults: ($) => $.emit(Events.RetryVaults()),
		MoreVaults: ($) => $.emit(Events.MoreVaults()),
		SetupOpened: ($, { kind }) => $.evolve({ setup: kind }),
		SetupReturned: ($) => {
			const { setup } = $.model
			return setup !== null
				? $.evolve({ setup: null }).emit(setup === "vaults" ? Events.RetryVaults() : Events.Retry())
				: $.model
		},
	},
	view: (h) => {
		const { workspace, servers, tools, vaultOptions, checks, checking, error } = h.props
		return credentialOptions(
			h,
			workspace,
			servers,
			tools,
			vaultOptions,
			checks,
			checking,
			{
				change: (workspace) => Message.Changed({ workspace }),
				retry: Message.Retry(),
				retryVaults: Message.RetryVaults(),
				moreVaults: Message.MoreVaults(),
				openSetup: (kind) => Message.SetupOpened({ kind }),
			},
			error,
		)
	},
})

function machineFields<M>(
	h: Html.H<M>,
	workspace: Workspace,
	credentials: ReadonlyArray<Credential>,
	vaults: ReadonlyArray<VaultName>,
	checking: boolean,
	change: (workspace: Workspace) => M,
) {
	const machine = workspace.machine
	const options = machineChoices(workspace, credentials)
	const result = workspaceMachine(workspace, credentials)
	const full = result.bindings.length >= MAX_MACHINE_CREDENTIALS
	const remove = (id: string) => {
		const { [id]: _previous, ...rest } = machine
		return change({ ...workspace, machine: rest })
	}
	return h.fieldset.attrs(sx(styles.fields)).children(
		h.legend.attrs(sx(ui.label)).children("Credentials for the machine"),
		h.p
			.attrs(sx(ui.controlHint))
			.children(
				"Requests from the session’s command line tools to a credential’s addresses are sent with that credential. The token is added outside the machine and never enters it.",
			),
		options.length === 0
			? h.p
					.attrs(sx(ui.controlHint))
					.children(
						credentials.length === 0
							? "Choose a vault above to list its credentials."
							: "None of these vaults' credentials covers a range of addresses. A machine credential needs a prefix scope; an exact one is for a single MCP server.",
					)
			: null,
		options.map((entry) => {
			const { id } = entry
			const env = machine[id]
			const problem = result.problems[id]
			return h.div
				.key(id)
				.attrs(sx(styles.fields))
				.children(
					h.label.attrs(sx(styles.row)).children(
						h.input
							.attr("type", "checkbox")
							.checked(env !== undefined)
							.disabled(full && env === undefined)
							.on("change", ({ checked }) =>
								checked ? change({ ...workspace, machine: { ...machine, [id]: "" } }) : remove(id),
							),
						labelOf(entry, vaults),
					),
					h.p.attrs(sx(ui.codeMuted, styles.machineBody)).children(entry.scope.targets.join(", ")),
					env === undefined
						? null
						: Field(
								h,
								{
									id: `workspace-machine-${id}`,
									label: "Variable for command line tools (optional)",
									style: styles.machineBody,
									description:
										"Set on the machine to a placeholder, never the token, for tools that need a token variable such as GH_TOKEN.",
									...(problem === undefined ? {} : { error: problem }),
								},
								(attrs) => [
									Input(h)
										.attrs({ ...attrs, placeholder: "GH_TOKEN" })
										.value(env)
										.on("input", ({ value }) =>
											change({ ...workspace, machine: { ...machine, [id]: value } }),
										),
								],
							),
				)
		}),
		checking
			? null
			: result.gone.map((id) =>
					Callout(h, "error", [
						`Credential ${shortId(id)} is unavailable in the selected vaults. Select its vault or remove the credential. `,
						Button(h, { size: "sm", variant: "ghost" })
							.on("click", remove(id))
							.children("Remove credential"),
					]).key(id),
				),
		full
			? h.p
					.attrs(sx(ui.controlHint))
					.children(`A session’s machine takes at most ${MAX_MACHINE_CREDENTIALS} credentials.`)
			: null,
	)
}
