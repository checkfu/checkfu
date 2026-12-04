import { searchToolCatalog } from "@checkfu/integrations/tool-catalog"
import { MAX_MCP_TOOL_NAME_LENGTH, MAX_MCP_TOOL_POLICIES } from "@checkfu/sdk/Schemas"
import { Button, ButtonLink, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { McpPreview, McpPreviewRequest } from "../../../api/src/Connection/McpPreview.ts"
import { toolStyles as styles } from "../agent-styles.ts"
import { ServerDraft } from "../effect-ui/AgentData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const MESSAGES = {
	invalid_server: "Enter a public HTTPS MCP server URL.",
	sign_in_required: "Sign in again from the Vault to check this connection.",
	too_large: "The server’s catalog exceeds the connection check limit.",
	unavailable: "Tools could not be listed. Check the server address and connection.",
	schema_unavailable: "The server did not provide a usable input schema for this tool.",
} as const
const failed = "The connection check failed. Try again."
const decode = Schema.decodeUnknownSync(McpPreview)

const loadCheck = async (input: McpPreviewRequest, signal: AbortSignal) => {
	const response = await fetch("/connections/tools", {
		method: "POST",
		body: new URLSearchParams(input),
		credentials: "same-origin",
		redirect: "error",
		signal,
	})
	if (!response.ok) {
		throw new Error(failed)
	}
	return decode(await response.json())
}

const CheckArgs = Schema.Struct({ connection: McpPreviewRequest })

class CheckTools extends Query.Service<CheckTools>()("dashboard/PreviewMcpTools", {
	args: CheckArgs,
	success: McpPreview,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ connection }) =>
		Effect.tryPromise({
			try: (signal) => loadCheck(connection, signal),
			catch: () => failed,
		}),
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
	Rule: { name: Schema.String },
})
const Events = UiSchema.TaggedEnum({ Rule: { name: Schema.String } })

export const ConnectionCheck = Html.component({
	name: "ConnectionCheck",
	props: Schema.Struct({
		id: Schema.String,
		connection: McpPreviewRequest,
		label: Schema.String,
		server: Schema.optionalKey(ServerDraft),
		reconnectHref: Schema.optionalKey(Schema.String),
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
			Check: ($) =>
				$.model.checked
					? $.evolve({ offset: 0, tool: null }).run(
							RefreshTools.make({ connection: $.props.connection }),
						)
					: $.evolve({ checked: true }),
			Search: ($, { query }) => $.evolve({ search: query.slice(0, 256), offset: 0, tool: null }),
			Page: ($, { offset }) => $.evolve({ offset, tool: null }),
			Inspect: ($, { name }) => $.evolve({ tool: $.model.tool === name ? null : name }),
			Rule: ($, { name }) => $.emit(Events.Rule({ name })),
		},
		view: (h, model) => {
			const { id, connection, label, server, reconnectHref } = h.props
			const { catalog, detail } = h.queries
			const result = valueOf(catalog)
			return h.div.attrs(sx(styles.section, styles.previewResults)).children(
				h.div.attrs(sx(styles.row)).children(
					h.p.attrs(sx(ui.controlHint)).children(label),
					Button(h, { size: "sm", variant: "outline" })
						.disabled(catalog.waiting)
						.on("click", Message.Check())
						.children(model.checked ? "Refresh tools" : "List tools"),
				),
				h.code.attrs(sx(ui.codeSmall, ui.muted, ui.breakAnywhere)).children(connection.server_url),
				model.checked && catalog.waiting && h.p.attr("role", "status").children("Listing tools…"),
				model.checked &&
					!catalog.waiting &&
					errorOf(catalog) !== undefined &&
					h.p.attr("role", "status").attrs(sx(ui.controlHint)).children(failed),
				model.checked &&
					!catalog.waiting &&
					result?.status === "listed" &&
					ListedTools(
						h,
						id,
						result.tools,
						server,
						"access" in connection,
						model,
						detail.waiting ? undefined : valueOf(detail),
						detail.waiting,
						errorOf(detail) !== undefined,
					),
				model.checked &&
					!catalog.waiting &&
					result !== undefined &&
					result.status !== "listed" &&
					result.status !== "schema" &&
					h.div.attrs(sx(styles.row)).children(
						h.p.attr("role", "status").attrs(sx(ui.controlHint)).children(MESSAGES[result.status]),
						reconnectHref !== undefined &&
							(result.status === "sign_in_required" || result.status === "unavailable") &&
							ButtonLink(h, reconnectHref, { size: "sm", variant: "outline" })
								.attrs(reconnectHref.startsWith("#") ? {} : { target: "_blank", rel: "noopener" })
								.children(
									reconnectHref.startsWith("#")
										? "Open account in Vault"
										: "Open account in Vault (new tab)",
								),
					),
			)
		},
	})
	.pipe(Component.provide([CheckTools.layer, RefreshTools.layer]))

function ListedTools(
	h: Html.H<typeof Message.Type>,
	id: string,
	tools: ReadonlyArray<{ readonly name: string; readonly description: string }>,
	server: typeof ServerDraft.Type | undefined,
	publicAccess: boolean,
	{
		search,
		offset,
		tool,
	}: { readonly search: string; readonly offset: number; readonly tool: string | null },
	detail: McpPreview | undefined,
	waiting: boolean,
	failedDetail: boolean,
) {
	if (tools.length === 0) {
		return h.p
			.attr("role", "status")
			.children(publicAccess ? "This server has no public tools." : "This account has no tools.")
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
			page.items.map(({ name, description }, index) => {
				const rule = server?.overrides.find((item) => item.name === name)
				const enabled = (rule?.enabled ?? server?.defaultEnabled) !== false
				const permission =
					(rule?.policy || server?.fallback) === "always_allow" ? "Always run" : "Ask first"
				const usableName = name.length > 0 && name.length <= MAX_MCP_TOOL_NAME_LENGTH
				const canAdd =
					server !== undefined &&
					rule === undefined &&
					usableName &&
					server.overrides.length < MAX_MCP_TOOL_POLICIES
				const detailId = `${id}-tool-${offset + index}`
				return h.li
					.key(name)
					.attrs(sx(styles.section))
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
											"aria-expanded": String(tool === name),
											"aria-controls": detailId,
										})
										.on("click", Message.Inspect({ name }))
										.children(tool === name ? "Hide schema" : "View schema"),
								canAdd &&
									Button(h, { size: "sm", variant: "outline" })
										.attr("aria-label", `Add rule for ${name}`)
										.on("click", Message.Rule({ name }))
										.children("Add rule"),
							),
						),
						tool === name &&
							h.div
								.attrs({ id: detailId, ...sx(styles.previewSchema) })
								.children(
									waiting && h.p.attr("role", "status").children("Loading schema…"),
									failedDetail && h.p.attr("role", "status").children(failed),
									detail?.status === "schema" &&
										detail.name === name &&
										h.div
											.attrs(sx(styles.section))
											.children(
												h.p.attrs(sx(ui.label)).children("Input schema"),
												h.pre
													.attrs(sx(styles.previewJson))
													.children(JSON.stringify(detail.input_schema, null, 2)),
												detail.output_schema !== undefined &&
													h.div
														.attrs(sx(styles.section))
														.children(
															h.p.attrs(sx(ui.label)).children("Output schema"),
															h.pre
																.attrs(sx(styles.previewJson))
																.children(JSON.stringify(detail.output_schema, null, 2)),
														),
											),
									detail !== undefined &&
										detail.status !== "schema" &&
										detail.status !== "listed" &&
										h.p.attr("role", "status").children(MESSAGES[detail.status]),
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
