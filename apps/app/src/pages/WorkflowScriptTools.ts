import { AutomationScriptToolName } from "@checkfu/sdk/AutomationRuns"
import {
	AutomationActionRetry,
	AutomationScriptCallLimit,
	AutomationConnections,
	AutomationScriptTools,
	DEFAULT_AUTOMATION_SCRIPT_CALLS,
	MAX_AUTOMATION_SCRIPT_CALLS,
	MAX_AUTOMATION_SCRIPT_TOOLS,
} from "@checkfu/sdk/Schemas"
import { Button, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
	McpDraft,
	emptyMcpDraft,
	mcpDraftOf,
	mcpNodeOf,
	workflowMcpFields,
} from "./WorkflowMcpEditor.ts"
import {
	OpenApiDraft,
	emptyOpenApiDraft,
	openApiDraftOf,
	openApiNodeOf,
	sameOpenApiTarget,
	workflowOpenApiFields,
} from "./WorkflowOpenApiEditor.ts"

import { workflowRetryFields } from "./WorkflowRetryFields.ts"

export const ScriptToolsFields = {
	tools: Schema.optionalKey(Schema.toEncoded(AutomationScriptTools)),
	max_calls: Schema.optionalKey(AutomationScriptCallLimit),
}

type Tool = (typeof AutomationScriptTools.Encoded)[string]
const isToolName = Schema.is(AutomationScriptToolName)
const Kind = Schema.Literals(["mcp", "openapi"])
const Draft = Schema.Struct({
	kind: Kind,
	previous: Schema.NullOr(Schema.String),
	name: Schema.String,
	idempotent: Schema.Boolean,
	retry: Schema.optionalKey(AutomationActionRetry),
	mcp: McpDraft,
	openapi: OpenApiDraft,
})
const emptyDraft = (kind: typeof Kind.Type): typeof Draft.Type => ({
	kind,
	previous: null,
	name: "",
	idempotent: false,
	mcp: emptyMcpDraft,
	openapi: emptyOpenApiDraft,
})

const toolOf = (draft: typeof Draft.Type): Tool | undefined => {
	const node = draft.kind === "mcp" ? mcpNodeOf(draft.mcp) : openApiNodeOf(draft.openapi)
	if (node === undefined) {
		return undefined
	}
	return {
		target: node.target,
		vault_id: node.vault_id,
		credential_id: node.credential_id,
		...(draft.idempotent ? { idempotent: true } : {}),
		...(draft.idempotent && draft.retry !== undefined ? { retry: draft.retry } : {}),
	}
}

const draftOf = (name: string, tool: Tool): typeof Draft.Type => {
	const node = { type: "tool" as const, ...tool, arguments: {}, then: { out: null, error: null } }
	const { target } = tool
	const initial = {
		...emptyDraft(target.type),
		previous: name,
		name,
		idempotent: tool.idempotent === true,
		...(tool.retry === undefined ? {} : { retry: tool.retry }),
	}
	return target.type === "mcp"
		? { ...initial, mcp: mcpDraftOf({ ...node, target }) }
		: { ...initial, openapi: openApiDraftOf({ ...node, target }) }
}

const Message = UiSchema.TaggedEnum({
	Add: { kind: Kind },
	Edit: { name: Schema.String },
	Change: { draft: Draft },
	Remove: { name: Schema.String },
	Limit: { limit: Schema.NullOr(AutomationScriptCallLimit) },
	Save: {},
	Cancel: {},
})
const Events = UiSchema.TaggedEnum({ Changed: ScriptToolsFields })

export const WorkflowScriptTools = Html.component({
	name: "WorkflowScriptTools",
	props: Schema.Struct({
		field: Schema.String,
		busy: Schema.Boolean,
		connections: Schema.optionalKey(AutomationConnections),
		...ScriptToolsFields,
	}),
	model: Schema.NullOr(Draft),
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: () => null,
	update: {
		Add: ($, { kind }) => $.model ?? emptyDraft(kind),
		Edit: ($, { name }) => {
			const tool = $.props.tools?.[name]
			return tool === undefined ? $.model : draftOf(name, tool)
		},
		Change: ($, { draft }) => {
			const previous = $.model
			if (
				previous !== null &&
				previous.kind === draft.kind &&
				(draft.kind === "openapi"
					? !sameOpenApiTarget(previous.openapi.target, draft.openapi.target)
					: previous.mcp.url.trim() !== draft.mcp.url.trim() ||
						previous.mcp.name.trim() !== draft.mcp.name.trim())
			) {
				const { retry: _retry, ...other } = draft
				return { ...other, idempotent: false }
			}
			return draft
		},
		Cancel: () => null,
		Save: ($) => {
			const draft = $.model
			if (draft === null) {
				return draft
			}
			const tool = toolOf(draft)
			const tools = $.props.tools ?? {}
			if (
				!isToolName(draft.name) ||
				tool === undefined ||
				(draft.previous !== draft.name && Object.hasOwn(tools, draft.name))
			) {
				return draft
			}
			const entries = Object.entries(tools).filter(([name]) => name !== draft.previous)
			const max_calls = $.props.max_calls
			return $.set(null).emit(
				Events.Changed({
					tools: Object.fromEntries([...entries, [draft.name, tool]]),
					...(max_calls === undefined ? {} : { max_calls }),
				}),
			)
		},
		Remove: ($, { name }) => {
			const entries = Object.entries($.props.tools ?? {}).filter(([key]) => key !== name)
			const max_calls = $.props.max_calls
			return $.set(null).emit(
				Events.Changed(
					entries.length === 0
						? {}
						: {
								tools: Object.fromEntries(entries),
								...(max_calls === undefined ? {} : { max_calls }),
							},
				),
			)
		},
		Limit: ($, { limit }) => {
			const tools = $.props.tools
			return $.emit(
				Events.Changed({
					...(tools === undefined ? {} : { tools }),
					...(limit === null ? {} : { max_calls: limit }),
				}),
			)
		},
	},
	view: (h, draft) => {
		const { field, busy, tools = {}, max_calls } = h.props
		const entries = Object.entries(tools)
		const button = (label: string, message: typeof Message.Type, disabled = false) =>
			Button(h, { type: "button", size: "sm", variant: "outline" })
				.disabled(busy || disabled)
				.on("click", message)
				.children(label)
		const nameError =
			draft !== null &&
			draft.name !== "" &&
			(!isToolName(draft.name) ||
				(draft.previous !== draft.name && Object.hasOwn(tools, draft.name)))
		return h.section.attr("aria-label", "Script tools").children(
			h.h4.attrs(sx(ui.label)).children("Script tools"),
			entries.length === 0
				? null
				: h.ul.children(
						entries.map(([name, tool]) =>
							h.li
								.key(name)
								.children(
									h.code.children(`tools.${name}`),
									` · ${tool.target.type === "mcp" ? tool.target.name : tool.target.operation.name}`,
									button(`Edit ${name}`, Message.Edit({ name }), draft !== null),
									button(`Remove ${name}`, Message.Remove({ name }), draft !== null),
								),
						),
					),
			entries.length === 0
				? null
				: Field(h, { id: `${field}-max-calls`, label: "Maximum calls per script" }, (attrs) => [
						Select(h)
							.attrs(attrs)
							.value(max_calls === undefined ? "" : String(max_calls))
							.disabled(busy)
							.on("change", ({ value }) =>
								Message.Limit({ limit: value === "" ? null : Number(value) }),
							)
							.children(
								h.option.attr("value", "").children(`Default (${DEFAULT_AUTOMATION_SCRIPT_CALLS})`),
								Array.from({ length: MAX_AUTOMATION_SCRIPT_CALLS }, (_, index) =>
									h.option
										.key(String(index + 1))
										.attr("value", String(index + 1))
										.children(String(index + 1)),
								),
							),
					]),
			draft === null
				? [
						button(
							"Add MCP tool",
							Message.Add({ kind: "mcp" }),
							entries.length >= MAX_AUTOMATION_SCRIPT_TOOLS,
						),
						button(
							"Add OpenAPI operation",
							Message.Add({ kind: "openapi" }),
							entries.length >= MAX_AUTOMATION_SCRIPT_TOOLS,
						),
					]
				: [
						Field(
							h,
							{
								id: `${field}-alias`,
								label: "Name in script",
								description: "Use tools.name(args) to call it.",
								...(nameError
									? {
											error:
												"Use a unique name starting with a letter, followed by letters, numbers, or underscores.",
										}
									: {}),
							},
							(attrs) => [
								Input(h)
									.attrs({ ...attrs, maxlength: "64" })
									.value(draft.name)
									.disabled(busy)
									.on("input", ({ value }) => Message.Change({ draft: { ...draft, name: value } })),
							],
						),
						...(draft.kind === "mcp"
							? workflowMcpFields(
									h,
									field,
									draft.mcp,
									busy,
									(mcp) => Message.Change({ draft: { ...draft, mcp } }),
									false,
									undefined,
									h.props.connections,
								)
							: workflowOpenApiFields(
									h,
									field,
									draft.openapi,
									busy,
									(openapi) => Message.Change({ draft: { ...draft, openapi } }),
									false,
									undefined,
									h.props.connections,
								)),
						Field(
							h,
							{
								id: `${field}-repeatable`,
								label: "Repeat after interruption",
								description: "Enable only for operations that are safe to repeat.",
							},
							(attrs) => [
								Select(h)
									.attrs(attrs)
									.value(draft.idempotent ? "yes" : "no")
									.disabled(busy)
									.on("change", ({ value }) =>
										Message.Change({ draft: { ...draft, idempotent: value === "yes" } }),
									)
									.children(
										h.option.attr("value", "no").children("Protect the write"),
										h.option.attr("value", "yes").children("Safe to repeat"),
									),
							],
						),
						...(draft.idempotent
							? workflowRetryFields(h, field, draft.retry, busy, (retry) => {
									const { retry: _previous, ...other } = draft
									return Message.Change({
										draft: retry === undefined ? other : { ...other, retry },
									})
								})
							: []),
						button(
							"Save script tool",
							Message.Save(),
							draft.name === "" || nameError || toolOf(draft) === undefined,
						),
						button("Cancel script tool", Message.Cancel()),
					],
		)
	},
})
