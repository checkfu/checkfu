import { Button, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { SESSION_AUTOMATION_MCP_SERVER } from "@checkfu/sdk/AgentInput"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { Style } from "@checkfu/ui/sx"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { isPolicy } from "../agent-draft.ts"
import type {
	CustomToolDraft,
	CustomToolProblem,
	Policy,
	ServerDraft,
	ServerProblem,
} from "../agent-draft.ts"
import { AgentTestAccount } from "../agent-test-setup.ts"
import { addCustomToolId, addServerId } from "../agent-styles.ts"
import { toolStyles as styles } from "../agent-tool-styles.ts"
import { Plus } from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import {
	CustomToolDraft as CustomDraftSchema,
	ServerDraft as ServerDraftSchema,
} from "../effect-ui/AgentData.ts"
import { AgentMcpPreview } from "./AgentMcpPreview.ts"
import { mcpConnector, mcpConnectors } from "../mcp-connectors.ts"

const POLICY_LABELS: Record<Policy | "", string> = {
	"": "Ask first (default)",
	always_allow: "Always run",
	always_ask: "Always ask first",
	allow_read_only: "Run reads, ask before changes",
}

const replace = <A>(items: ReadonlyArray<A>, index: number, value: A) =>
	items.map((entry, at) => (at === index ? value : entry))
const without = <A>(items: ReadonlyArray<A>, index: number) => items.filter((_, at) => at !== index)

function textField<M>(
	h: Html.H<M>,
	id: string,
	label: string,
	value: string,
	change: (value: string) => M,
	options: {
		readonly placeholder?: string
		readonly width?: Style
		readonly error?: string | undefined
		readonly url?: boolean
		readonly openedBy?: string
	} = {},
) {
	return Field(
		h,
		{
			id,
			label,
			...(options.width === undefined ? {} : { style: options.width }),
			...(options.error === undefined ? {} : { error: options.error }),
		},
		(attrs) => [
			Input(h, { style: ui.code })
				.attrs({
					...attrs,
					required: "",
					placeholder: options.placeholder,
					type: options.url ? "url" : "text",
				})
				.onMount(takesFocusFrom(options.openedBy))
				.value(value)
				.on("input", ({ value }) => change(value)),
		],
	)
}

const remove = <M>(h: Html.H<M>, label: string, message: M) =>
	Button(h, { variant: "ghost", size: "icon-sm", style: styles.besideField })
		.attr("aria-label", label)
		.on("click", message)
		.children(h.span.attr("aria-hidden", "true").children("×"))

const takesFocusFrom = (id: string | undefined) =>
	FocusOnMount(id === undefined ? { enabled: false } : { enabled: true, onlyFromId: id })

const connectorFor = (url: string) =>
	url === SESSION_AUTOMATION_MCP_SERVER.url
		? SESSION_AUTOMATION_MCP_SERVER.name
		: (mcpConnectors.find(([, entry]) => entry.mcp.url === url)?.[0] ?? "")

function ServerFields<M>(
	h: Html.H<M>,
	server: ServerDraft,
	problem: ServerProblem | undefined,
	change: (server: ServerDraft) => M,
	removeMessage: M,
	testAccount: typeof AgentTestAccount.Type | undefined,
	chooseAccount: (account: typeof AgentTestAccount.Type | null) => M,
) {
	const id = `agent-server-${server.row}`
	const errorFor = (field: ServerProblem["field"], rule?: number) =>
		problem?.field === field && problem.rule === rule ? problem.message : undefined
	const selected = connectorFor(server.url)
	const changeUrl = (url: string, suggestedName: string) =>
		change({ ...server, name: server.nameEdited ? server.name : suggestedName, url })
	const changeOverrides = (overrides: ServerDraft["overrides"]) => change({ ...server, overrides })
	const policies = ["", "always_ask", "allow_read_only", "always_allow"] as const
	const selectedOnly = server.defaultEnabled === false
	return h.div
		.key(server.row)
		.attrs(sx(styles.toolCard))
		.children(
			server.savedUrl !== undefined
				? null
				: Field(h, { id: `${id}-connector`, label: "Connector" }, (attrs) => [
						Select(h)
							.attrs(attrs)
							.onMount(takesFocusFrom(addServerId))
							.value(selected)
							.on("change", ({ value }) => {
								if (value === SESSION_AUTOMATION_MCP_SERVER.name) {
									return change({ ...server, ...SESSION_AUTOMATION_MCP_SERVER, nameEdited: false })
								}
								const entry = mcpConnector(value)
								return changeUrl(entry?.mcp.url ?? "", value)
							})
							.children(
								h.option.attr("value", "").children("Custom MCP server"),
								h.option
									.attr("value", SESSION_AUTOMATION_MCP_SERVER.name)
									.children("Checkfu scheduled follow-ups"),
								mcpConnectors.map(([key, entry]) =>
									h.option.key(key).attr("value", key).children(entry.name),
								),
							),
					]),
			h.div.attrs(sx(styles.serverFields)).children(
				textField(
					h,
					`${id}-name`,
					"Name",
					server.name,
					(name) => change({ ...server, name, nameEdited: true }),
					{
						placeholder: "github",
						width: styles.serverName,
						error: errorFor("name"),
					},
				),
				textField(h, `${id}-url`, "URL", server.url, (url) => changeUrl(url, connectorFor(url)), {
					placeholder: "https://mcp.example.com/mcp",
					width: ui.shrinkable,
					url: true,
					error: errorFor("url"),
				}),
				remove(h, `Remove ${server.name || "this server"}`, removeMessage),
			),
			server.sendCallerToken &&
				h.p
					.attrs(sx(ui.controlHint))
					.children(
						server.url === server.savedUrl
							? "This server receives a signed caller token with each tool call."
							: "The new URL won’t receive caller tokens. You can enable them in YAML.",
					),
			selected === SESSION_AUTOMATION_MCP_SERVER.name
				? h.p
						.attrs(sx(ui.controlHint))
						.children(
							"Lets a Session schedule a workflow that can message itself. This connector needs no Vault credential.",
						)
				: URL.canParse(server.url) &&
						AgentMcpPreview(h, {
							key: server.url,
							props: { server, ...(testAccount === undefined ? {} : { testAccount }) },
							onEmit: {
								TestAccount: ({ account }) => chooseAccount(account),
								Rule: ({ name }) =>
									changeOverrides([
										...server.overrides,
										{ name, policy: "", enabled: selectedOnly ? true : undefined },
									]),
							},
						}),
			h.div.attrs(sx(styles.permissionFields)).children(
				Field(
					h,
					{
						id: `${id}-access`,
						label: "Available tools",
						description: selectedOnly
							? "Include each tool you want the agent to use. New tools start disabled."
							: "The agent can use tools added by the server unless a rule excludes them.",
					},
					(attrs) => [
						Select(h)
							.attrs(attrs)
							.value(selectedOnly ? "selected" : "all")
							.on("change", ({ value }) =>
								change({ ...server, defaultEnabled: value === "selected" ? false : undefined }),
							)
							.children(
								h.option.attr("value", "all").children("All tools"),
								h.option.attr("value", "selected").children("Only selected tools"),
							),
					],
				),
				Field(h, { id: `${id}-permission`, label: "Permissions" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(server.fallback)
						.on("change", ({ value }) =>
							change({ ...server, fallback: isPolicy(value) ? value : "" }),
						)
						.children(
							policies.map((value) =>
								h.option.key(value).attr("value", value).children(POLICY_LABELS[value]),
							),
						),
				]),
				server.overrides.map((override, index) => {
					if (override.match !== undefined) {
						return h.p
							.key(String(index))
							.attrs(sx(ui.controlHint))
							.children(
								override.match === "prefix"
									? `Tools starting with ${override.name} · ${POLICY_LABELS[override.policy]}. Edit this rule in YAML.`
									: `${override.name} uses the server default instead of the prefix rule. Edit this exception in YAML.`,
							)
					}
					return h.div
						.key(String(index))
						.attrs(sx(styles.toolRule, styles.topAligned))
						.children(
							textField(
								h,
								`${id}-tool-${index}`,
								"Tool",
								override.name,
								(name) => changeOverrides(replace(server.overrides, index, { ...override, name })),
								{
									placeholder: "create_issue",
									width: styles.toolRuleName,
									error: errorFor("rule", index),
								},
							),
							Field(h, { id: `${id}-tool-access-${index}`, label: "Tool access" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(String(override.enabled ?? ""))
									.on("change", ({ value }) =>
										changeOverrides(
											replace(server.overrides, index, {
												...override,
												enabled: value === "" ? undefined : value === "true",
											}),
										),
									)
									.children(
										h.option.attr("value", "").children("Same as the server"),
										h.option.attr("value", "true").children("Include"),
										h.option.attr("value", "false").children("Exclude"),
									),
							]),
							Field(h, { id: `${id}-tool-permission-${index}`, label: "Permission" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(override.policy)
									.on("change", ({ value }) =>
										changeOverrides(
											replace(server.overrides, index, {
												...override,
												policy: isPolicy(value) ? value : "",
											}),
										),
									)
									.children(
										policies.map((value) =>
											h.option
												.key(value)
												.attr("value", value)
												.children(value === "" ? "Same as the server" : POLICY_LABELS[value]),
										),
									),
							]),
							remove(
								h,
								`Remove the rule for ${override.name || "this tool"}`,
								changeOverrides(without(server.overrides, index)),
							),
						)
				}),
				Button(h, { variant: "ghost", size: "sm" })
					.on("click", () =>
						changeOverrides([
							...server.overrides,
							{ name: "", policy: "always_ask", enabled: selectedOnly ? true : undefined },
						]),
					)
					.children(Plus(h), "Rule for one tool"),
			),
		)
}

function CustomToolFields<M>(
	h: Html.H<M>,
	tool: CustomToolDraft,
	index: number,
	problem: CustomToolProblem | undefined,
	change: (tool: CustomToolDraft) => M,
	removeMessage: M,
) {
	const id = `agent-custom-tool-${index}`
	const errorFor = (field: CustomToolProblem["field"]) =>
		problem?.field === field ? problem.message : undefined
	const descriptionError = errorFor("description")
	const schemaError = errorFor("schema")
	return h.div
		.key(String(index))
		.attrs(sx(styles.toolCard))
		.children(
			h.div.attrs(sx(styles.row, styles.topAligned)).children(
				textField(h, `${id}-name`, "Name", tool.name, (name) => change({ ...tool, name }), {
					placeholder: "lookup_customer",
					openedBy: addCustomToolId,
					width: ui.fill,
					error: errorFor("name"),
				}),
				remove(h, `Remove ${tool.name || "this tool"}`, removeMessage),
			),
			Field(
				h,
				{
					id: `${id}-description`,
					label: "Description",
					...(descriptionError === undefined ? {} : { error: descriptionError }),
				},
				(attrs) => [
					Input(h, { invalid: descriptionError !== undefined })
						.attrs({ ...attrs, required: "" })
						.value(tool.description)
						.on("input", ({ value }) => change({ ...tool, description: value })),
				],
			),
			Field(
				h,
				{
					id: `${id}-schema`,
					label: "Input schema",
					description: "JSON Schema for the arguments the model sends.",
					...(schemaError === undefined ? {} : { error: schemaError }),
				},
				(attrs) => [
					Textarea(h, { style: ui.codeSmall, invalid: schemaError !== undefined })
						.attrs({ ...attrs, rows: "6", spellcheck: "false" })
						.value(tool.schema)
						.on("input", ({ value }) => change({ ...tool, schema: value })),
				],
			),
		)
}

const ServerMessage = UiSchema.TaggedEnum({
	Changed: { server: ServerDraftSchema },
	Removed: {},
	TestAccount: { account: Schema.NullOr(AgentTestAccount) },
})

export const AgentServerRow = Html.component({
	name: "AgentMcpServerRow",
	props: Schema.Struct({
		server: ServerDraftSchema,
		problem: Schema.optional(
			Schema.Struct({
				field: Schema.Literals(["name", "url", "rule"]),
				message: Schema.String,
				rule: Schema.optionalKey(Schema.Int),
			}),
		),
		testAccount: Schema.optional(AgentTestAccount),
	}),
	model: Schema.Null,
	message: ServerMessage,
	events: ServerMessage,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) =>
		ServerFields(
			h,
			h.props.server,
			h.props.problem,
			(server) => ServerMessage.Changed({ server }),
			ServerMessage.Removed(),
			h.props.testAccount,
			(account) => ServerMessage.TestAccount({ account }),
		),
})

const CustomMessage = UiSchema.TaggedEnum({ Changed: { tool: CustomDraftSchema }, Removed: {} })

export const AgentCustomToolRow = Html.component({
	name: "AgentCustomToolRow",
	props: Schema.Struct({
		tool: CustomDraftSchema,
		index: Schema.Finite,
		problem: Schema.optional(
			Schema.Struct({
				field: Schema.Literals(["name", "description", "schema"]),
				message: Schema.String,
			}),
		),
	}),
	model: Schema.Null,
	message: CustomMessage,
	events: CustomMessage,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) =>
		CustomToolFields(
			h,
			h.props.tool,
			h.props.index,
			h.props.problem,
			(tool) => CustomMessage.Changed({ tool }),
			CustomMessage.Removed(),
		),
})
