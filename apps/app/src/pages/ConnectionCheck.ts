import { MAX_MCP_TOOL_NAME_LENGTH, MAX_MCP_TOOL_POLICIES } from "@checkfu/sdk/Schemas"
import { Button, ButtonLink, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { McpPreview, McpPreviewRequest } from "@checkfu/api/Connection/McpPreview"
import { toolFormStyles } from "../agent-styles.ts"
import { toolStyles as styles } from "../agent-tool-styles.ts"
import { ServerDraft } from "../effect-ui/AgentData.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import { SignInNewTab } from "../effect-ui/SignInNewTab.ts"
import { OTHER_KEY, OTHER_KEY_STATUS } from "../../session-scope.ts"
import { dashboardFetch } from "../dashboard-fetch.ts"

const MESSAGES = {
	invalid_server: "Enter a public HTTPS MCP server URL.",
	sign_in_required: "Reconnect this account in its Vault, then refresh the tools.",
	oauth_tokens_required:
		"Update this account’s OAuth tokens through the Vault API, then refresh the tools.",
	too_large: "The server’s catalog exceeds the connection check limit.",
	unavailable: "Tools could not be listed. Check the server address and connection.",
	schema_unavailable: "The server did not provide a usable input schema for this tool.",
} as const
const CheckFailure = Schema.Struct({
	status: Schema.Literals(["signed_out", "failed"]),
	reason: Schema.optionalKey(Schema.String),
})
const CheckResult = Schema.Union([McpPreview, CheckFailure])
const checkFailed = Schema.is(CheckFailure)
const decode = Schema.decodeUnknownSync(McpPreview)

const loadCheck = async (
	input: McpPreviewRequest,
	signal: AbortSignal,
): Promise<typeof CheckResult.Type> => {
	const response = await dashboardFetch("/connections/tools", {
		method: "POST",
		body: new URLSearchParams(input),
		credentials: "same-origin",
		redirect: "error",
		signal,
	})
	if (response.status === 401) {
		return { status: "signed_out" }
	}
	if (response.status === OTHER_KEY_STATUS) {
		return { status: "failed", reason: OTHER_KEY }
	}
	return response.ok ? decode(await response.json()) : { status: "failed" }
}

const CheckArgs = Schema.Struct({ connection: McpPreviewRequest })

class CheckTools extends Query.Service<CheckTools>()("dashboard/PreviewMcpTools", {
	args: CheckArgs,
	success: CheckResult,
	staleTime: "Infinity",
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ connection }) =>
		Effect.tryPromise({
			try: (signal) => loadCheck(connection, signal),
			catch: () => ({ status: "failed" as const }),
		}).pipe(
			// Keep failures as results too, so returning to the tab never contacts the account.
			Effect.catch(Effect.succeed),
		),
	)
}

class RefreshTools extends Command.Service<RefreshTools>()("dashboard/RefreshMcpPreview", {
	args: CheckArgs,
	invalidates: (args) => [CheckTools.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({
	Check: {},
	Search: { query: Schema.String },
	Page: { offset: Schema.Int },
	Inspect: { name: Schema.String },
	RetrySchema: {},
	SelectTool: { name: Schema.String, inputSchema: Schema.optionalKey(Schema.JsonObject) },
})
const Events = UiSchema.TaggedEnum({
	Selected: { name: Schema.String, inputSchema: Schema.optionalKey(Schema.JsonObject) },
})

export const ConnectionCheck = Html.component({
	name: "ConnectionCheck",
	props: Schema.Struct({
		id: Schema.String,
		connection: McpPreviewRequest,
		label: Schema.String,
		server: Schema.optionalKey(ServerDraft),
		reconnectHref: Schema.optionalKey(Schema.String),
		chooseTool: Schema.optionalKey(Schema.Boolean),
		mapArguments: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({
		checked: Schema.Boolean,
		search: Schema.String,
		offset: Schema.Int,
		tool: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		catalog: {
			query: CheckTools,
			args: ({ model, props }) => (model.checked ? { connection: props.connection } : undefined),
			dropPrevious: true,
		},
		detail: {
			query: CheckTools,
			args: ({ model, props }) =>
				model.tool === null
					? undefined
					: { connection: { ...props.connection, tool_name: model.tool } },
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({ checked: false, search: "", offset: 0, tool: null }),
		update: {
			Check: ($) => {
				if ($.queries.catalog.waiting) {
					return $.model
				}
				return $.model.checked
					? $.evolve({ offset: 0, tool: null }).run(
							RefreshTools.make({ connection: $.props.connection }),
						)
					: $.evolve({ checked: true })
			},
			Search: ($, { query }) => $.evolve({ search: query.slice(0, 256), offset: 0, tool: null }),
			Page: ($, { offset }) => $.evolve({ offset, tool: null }),
			Inspect: ($, { name }) => $.evolve({ tool: $.model.tool === name ? null : name }),
			RetrySchema: ($) =>
				$.model.tool === null || $.queries.detail.waiting
					? $.model
					: $.run(
							RefreshTools.make({
								connection: { ...$.props.connection, tool_name: $.model.tool },
							}),
						),
			SelectTool: ($, { name, inputSchema }) =>
				$.emit(Events.Selected({ name, ...(inputSchema === undefined ? {} : { inputSchema }) })),
		},
		view: (h, model) => {
			const { id, connection, label, server, reconnectHref } = h.props
			const { catalog, detail } = h.queries
			const result = valueOf(catalog)
			return h.div.attrs(sx(toolFormStyles.section, styles.previewResults)).children(
				h.div.attrs(sx(styles.row)).children(
					h.p.attrs(sx(ui.controlHint)).children(label),
					Button(h, { size: "sm", variant: "outline" })
						.attr("aria-disabled", catalog.waiting ? "true" : undefined)
						.on("click", Message.Check())
						.children(model.checked ? "Refresh tools" : "List tools"),
				),
				h.code.attrs(sx(ui.codeSmall, ui.muted, ui.breakAnywhere)).children(connection.server_url),
				model.checked && catalog.waiting && h.p.attr("role", "status").children("Listing tools…"),
				model.checked &&
					!catalog.waiting &&
					checkFailed(result) &&
					Callout(h, "error", [
						result.status === "signed_out"
							? SignInToRetry(h)
							: (result.reason ?? "Could not list tools. Refresh to try again."),
					]),
				model.checked &&
					!catalog.waiting &&
					result?.status === "listed" &&
					ListedTools(
						h,
						id,
						result,
						server,
						{
							chooseTool: h.props.chooseTool === true,
							mapArguments: h.props.mapArguments === true,
							publicAccess: "access" in connection,
						},
						model,
						detail.waiting ? undefined : valueOf(detail),
						detail.waiting,
						reconnectHref,
					),
				model.checked &&
					!catalog.waiting &&
					result !== undefined &&
					!checkFailed(result) &&
					result.status !== "listed" &&
					result.status !== "schema" &&
					ConnectionNotice(h, result.status, reconnectHref),
			)
		},
	})
	.pipe(Component.provide([CheckTools.layer, RefreshTools.layer]))

function SignInToRetry(h: Html.H<typeof Message.Type>) {
	return h.span.children("Sign in to Checkfu, then retry here. ", SignInNewTab(h))
}

export function mcpArgumentProperties(inputSchema: Schema.JsonObject | undefined) {
	const properties = inputSchema?.["properties"]
	return properties !== undefined &&
		properties !== null &&
		typeof properties === "object" &&
		!Array.isArray(properties)
		? Object.entries<Schema.Json>(properties).slice(0, 32)
		: []
}

const isAccountFailure = (status: keyof typeof MESSAGES) =>
	status === "sign_in_required" || status === "oauth_tokens_required" || status === "unavailable"

function ConnectionNotice(
	h: Html.H<typeof Message.Type>,
	status: keyof typeof MESSAGES,
	reconnectHref: string | undefined,
) {
	const inVault = reconnectHref?.startsWith("#") === true
	return h.div.attrs(sx(styles.row)).children(
		h.p.attr("role", "status").attrs(sx(ui.controlHint)).children(MESSAGES[status]),
		reconnectHref !== undefined &&
			isAccountFailure(status) &&
			ButtonLink(h, reconnectHref, { size: "sm", variant: "outline" })
				.attrs(inVault ? {} : { target: "_blank", rel: "noopener" })
				.children(inVault ? "Open account in Vault" : "Open account in Vault (new tab)"),
	)
}

export const toolPage = <Tool extends { readonly name: string; readonly description: string }>(
	tools: ReadonlyArray<Tool>,
	search: string,
	offset: number,
	size: number,
) => {
	const words = search
		.toLowerCase()
		.split(/\s+/u)
		.filter((word) => word !== "")
	const found = tools.filter(({ name, description }) => {
		const text = `${name} ${description}`.toLowerCase()
		return words.every((word) => text.includes(word))
	})
	return {
		items: found.slice(offset, offset + size),
		total: found.length,
		nextOffset: offset + size < found.length ? offset + size : null,
	}
}

function ListedTools(
	h: Html.H<typeof Message.Type>,
	id: string,
	{ tools, catalog }: Extract<McpPreview, { readonly status: "listed" }>,
	server: typeof ServerDraft.Type | undefined,
	{
		chooseTool,
		mapArguments,
		publicAccess,
	}: {
		readonly chooseTool: boolean
		readonly mapArguments: boolean
		readonly publicAccess: boolean
	},
	{
		search,
		offset,
		tool,
	}: { readonly search: string; readonly offset: number; readonly tool: string | null },
	detail: typeof CheckResult.Type | undefined,
	waiting: boolean,
	reconnectHref: string | undefined,
) {
	if (tools.length === 0) {
		return h.p
			.attr("role", "status")
			.children(publicAccess ? "This server has no public tools." : "This account has no tools.")
	}
	const pageSize = 10
	const page = toolPage(tools, search, offset, pageSize)
	return h.div.attrs(sx(toolFormStyles.section, styles.previewResults)).children(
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
		catalog &&
			h.p
				.attrs(sx(ui.controlHint))
				.children("Catalog server: tools it marks read-only run without asking by default."),
		h.ul.attrs(sx(styles.previewList)).children(
			page.items.map(({ name, description, effect }, index) => {
				const rules = server?.overrides ?? []
				const rule = rules.find((item) => item.match === undefined && item.name === name)
				const enabled = (rule?.enabled ?? server?.defaultEnabled) !== false
				const excluded = rules.some((item) => item.match === "exclude" && item.name === name)
				const prefix = excluded
					? undefined
					: rules
							.filter((item) => item.match === "prefix" && name.startsWith(item.name))
							.sort((a, b) => b.name.length - a.name.length)[0]
				const policy = rule?.policy || prefix?.policy || server?.fallback
				const permission =
					policy === "always_allow" || (!policy && effect === "read")
						? "Always run"
						: policy === "allow_read_only"
							? "Runs if marked read-only, otherwise asks first"
							: "Ask first"
				const usableName = name.length > 0 && name.length <= MAX_MCP_TOOL_NAME_LENGTH
				const canAdd =
					server !== undefined &&
					rule === undefined &&
					usableName &&
					server.overrides.length < MAX_MCP_TOOL_POLICIES
				const detailId = `${id}-tool-${offset + index}`
				return h.li
					.key(name)
					.attrs(sx(toolFormStyles.section))
					.children(
						h.div.attrs(sx(styles.previewItem)).children(
							h.div.children(
								h.code.attrs(sx(ui.codeSmall)).children(name),
								server !== undefined &&
									h.p
										.attrs(sx(ui.controlHint))
										.children(enabled ? `Included · ${permission}` : "Excluded"),
								description !== "" && h.p.attrs(sx(ui.controlHint)).children(description),
							),
							h.div.attrs(sx(styles.row)).children(
								usableName &&
									Button(h, { size: "sm", variant: "outline" })
										.attrs({
											"aria-label": `Inspect ${name}`,
											"aria-expanded": tool === name ? "true" : "false",
											"aria-controls": detailId,
										})
										.on("click", Message.Inspect({ name }))
										.children(tool === name ? "Hide schema" : "View schema"),
								canAdd &&
									Button(h, { size: "sm", variant: "outline" })
										.attr("aria-label", `Add rule for ${name}`)
										.on("click", Message.SelectTool({ name }))
										.children("Add rule"),
								chooseTool &&
									name.length > 0 &&
									name.length <= 256 &&
									Button(h, { size: "sm", variant: "outline" })
										.attr("aria-label", `Use ${name}`)
										.on("click", Message.SelectTool({ name }))
										.children("Use tool"),
							),
						),
						tool === name &&
							h.div.attrs({ id: detailId, ...sx(styles.previewSchema) }).children(
								waiting && h.p.attr("role", "status").children("Loading schema…"),
								checkFailed(detail) &&
									Callout(h, "error", [
										detail.status === "signed_out"
											? SignInToRetry(h)
											: (detail.reason ?? "Could not read this schema. "),
										Button(h, { size: "sm", variant: "outline" })
											.on("click", Message.RetrySchema())
											.children("Retry schema"),
									]),
								detail?.status === "schema" &&
									detail.name === name &&
									h.div.attrs(sx(toolFormStyles.section)).children(
										h.p.attrs(sx(ui.label)).children("Input schema"),
										h.pre
											.attrs(sx(styles.previewJson))
											.children(JSON.stringify(detail.input_schema, null, 2)),
										mapArguments &&
											mcpArgumentProperties(detail.input_schema).length > 0 &&
											Button(h, { size: "sm", variant: "outline" })
												.attr("aria-label", `Map arguments for ${name}`)
												.on("click", Message.SelectTool({ name, inputSchema: detail.input_schema }))
												.children("Map arguments"),
										detail.output_schema !== undefined &&
											h.div
												.attrs(sx(toolFormStyles.section))
												.children(
													h.p.attrs(sx(ui.label)).children("Output schema"),
													h.pre
														.attrs(sx(styles.previewJson))
														.children(JSON.stringify(detail.output_schema, null, 2)),
												),
									),
								detail !== undefined &&
									!checkFailed(detail) &&
									detail.status !== "schema" &&
									detail.status !== "listed" &&
									h.div
										.attrs(sx(toolFormStyles.section))
										.children(
											ConnectionNotice(h, detail.status, reconnectHref),
											isAccountFailure(detail.status) &&
												Button(h, { size: "sm", variant: "outline" })
													.on("click", Message.RetrySchema())
													.children("Retry schema"),
										),
							),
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
