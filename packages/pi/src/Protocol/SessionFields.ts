import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import {
	McpServerName,
	PositiveInt,
	ResourceId,
	TextBlock,
	ToolRejection,
} from "./ProtocolSchemas.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_INPUT_JSON_LENGTH } from "./Limits.ts"

export {
	ModelUsage,
	MessageText,
	NonNegativeInt,
	ResourceId,
	ToolRejection,
} from "./ProtocolSchemas.ts"
export type { TextBlock } from "./ProtocolSchemas.ts"
export { MAX_IDENTIFIER_LENGTH } from "./ProtocolSchemas.ts"
export {
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_TOOL_CALLS_PER_TURN,
	MAX_TOOL_INPUT_JSON_LENGTH,
	MAX_TOOL_RESULT_TEXT_LENGTH,
} from "./Limits.ts"

export const ModelReplyBlockLengths = Schema.Array(PositiveInt).check(
	Schema.isMinLength(2),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
)

export const MAX_ACTION_INPUT_JSON_LENGTH = 65_536
export const MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH = 100_000
export const MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH = 1_048_576

export const ToolInput = Schema.String.check(Schema.isMaxLength(MAX_TOOL_INPUT_JSON_LENGTH)).pipe(
	Schema.decodeTo(Schema.Unknown, SchemaTransformation.fromJsonString()),
	Schema.decodeTo(Schema.JsonObject),
)

export const ActionInput = Schema.String.check(
	Schema.isMaxLength(MAX_ACTION_INPUT_JSON_LENGTH),
).pipe(
	Schema.decodeTo(Schema.Unknown, SchemaTransformation.fromJsonString()),
	Schema.decodeTo(Schema.JsonObject),
)

export const ToolResultText = Schema.String.check(Schema.isMaxLength(16_384))

export const MAX_TOOL_TITLE_LENGTH = 120

export const ToolTitle = Schema.String.check(
	Schema.makeFilter((title) => Array.from(title).length <= MAX_TOOL_TITLE_LENGTH),
)

export const ToolAnnotations = Schema.Struct({
	read_only: Schema.optionalKey(Schema.Boolean),
	destructive: Schema.optionalKey(Schema.Boolean),
	idempotent: Schema.optionalKey(Schema.Boolean),
})
export type ToolAnnotations = typeof ToolAnnotations.Type

export const PermissionRule = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
	match: Schema.Literals(["prefix", "exclude"]),
})
export type PermissionRule = typeof PermissionRule.Type
export const PermissionSource = Schema.Literals(["configured", "default", "annotation", "method"])
export type PermissionSource = typeof PermissionSource.Type

export const ToolKind = Schema.Literals([
	"read",
	"search",
	"write",
	"execute",
	"web",
	"checkfu",
	"other",
])
export type ToolKind = typeof ToolKind.Type

const READ_TOOLS = new Set([
	"read",
	"read_file",
	"read_image",
	"view_image",
	"view_file",
	"view_file_outline",
	"view_code_item",
	"cat",
	"ls",
	"list_dir",
	"list_files",
	"copy_file",
])
const SEARCH_TOOLS = new Set([
	"find",
	"glob",
	"grep",
	"search",
	"find_by_name",
	"grep_search",
	"ripgrep",
	"list_code_definition_names",
])
const WRITE_TOOLS = new Set([
	"write",
	"write_file",
	"write_to_file",
	"edit",
	"edit_file",
	"replace_file_content",
	"multi_replace_file_content",
	"apply_patch",
	"patch",
	"delete",
	"delete_file",
	"notebookedit",
])
const EXECUTE_TOOLS = new Set([
	"bash",
	"shell",
	"exec",
	"exec_command",
	"shell_command",
	"run_command",
	"local_shell",
	"command_status",
	"send_command_input",
	"process_start",
	"process_read",
	"process_write",
	"process_stop",
	"process_list",
	"process_watch",
])
const WEB_TOOLS = new Set([
	"web_search",
	"websearch",
	"web_fetch",
	"web_extract",
	"web_screenshot",
	"webfetch",
	"search_web",
	"read_url_content",
	"google_search",
])
const CHECKFU_TOOLS = new Set([
	"save_artifact",
	"workspace_history",
	"workspace_diff",
	"workspace_restore",
	"send_channel_message",
	"request_connection",
	"codemode",
	"tool_search",
	"subagent",
	"subagent_start",
	"subagent_read",
	"subagent_message",
	"subagent_wait",
	"subagent_diff",
	"subagent_merge",
	"subagent_stop",
	"subagent_list",
	"checkfu_followups",
	"memory_read",
	"memory_write",
	"memory_list",
	"memory_delete",
	"read_upload",
	"read_artifact",
	"copy_upload_to_workspace",
	"history_search",
	"history_read",
	"search_history",
	"read_history",
	"ask_user",
])

export const classifyToolKind = (name: string, mcpServerName?: string): ToolKind => {
	if (mcpServerName !== undefined && mcpServerName !== "builtin") {
		return "checkfu"
	}
	const lower = name.toLowerCase()
	if (READ_TOOLS.has(lower)) {
		return "read"
	}
	if (SEARCH_TOOLS.has(lower)) {
		return "search"
	}
	if (WRITE_TOOLS.has(lower)) {
		return "write"
	}
	if (EXECUTE_TOOLS.has(lower)) {
		return "execute"
	}
	if (WEB_TOOLS.has(lower)) {
		return "web"
	}
	if (CHECKFU_TOOLS.has(lower)) {
		return "checkfu"
	}
	return "other"
}

export const UNATTENDED_APPROVAL_REFUSAL =
	"This tool needs a person's approval and the Session is unattended. Continue without it and explain what you could not do."

export const UNATTENDED_RESULT_REFUSAL =
	"This tool needs a result from the owner and the Session is unattended. Continue without it and explain what you could not do."

export const UNANSWERED_CONFIRMATION =
	"Nobody answered the request to run this call in time, so it did not run. Continue without it and explain what you could not do."

export const UNANSWERED_RESULT =
	"Nobody returned a result for this call in time. Continue without it and explain what you could not do."

export const ToolUse = Schema.Struct({
	type: Schema.Literal("tool_use"),
	tool_use_id: ResourceId,
	name: ResourceId,
	tool_kind: Schema.optionalKey(ToolKind),
	input: ToolInput,
	truncated: Schema.optionalKey(Schema.Literal(true)),
	mcp_server_name: Schema.optionalKey(McpServerName),
	tool_title: Schema.optionalKey(ToolTitle),
	tool_annotations: Schema.optionalKey(ToolAnnotations),
	permission_source: Schema.optionalKey(PermissionSource),
	permission_rule: Schema.optionalKey(PermissionRule),
	evaluated_permission: Schema.optionalKey(Schema.Literal("allow")),
	subagent_id: Schema.optionalKey(ResourceId),
})
export type ToolUse = typeof ToolUse.Type

/** When a tool call that ran in the session's machine started, and how long it took. */
export const MachineTime = Schema.Struct({
	started_at: Schema.String,
	duration_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	setup_ms: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type MachineTime = typeof MachineTime.Type

/** A view a connected server offers with a tool: an MCP `ui://` resource. */
export const McpViewUri = Schema.String.check(
	Schema.isStartingWith("ui://"),
	Schema.isMaxLength(2048),
)
export const McpView = Schema.Struct({
	uri: McpViewUri,
	mime_type: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
})
export const McpServerView = Schema.Struct({ server_name: McpServerName, ...McpView.fields })
export type McpServerView = typeof McpServerView.Type

export const ToolResult = Schema.Struct({
	type: Schema.Literal("tool_result"),
	tool_use_id: ResourceId,
	content: Schema.Array(TextBlock),
	is_error: Schema.Boolean,
	truncated: Schema.optionalKey(Schema.Literal(true)),
	rejected: Schema.optionalKey(ToolRejection),
	mcp: Schema.optionalKey(Schema.Literal(true)),
	unconfirmed: Schema.optionalKey(Schema.Literal(true)),
	machine: Schema.optionalKey(MachineTime),
	ui: Schema.optionalKey(McpServerView),
	subagent_session_id: Schema.optionalKey(ResourceId),
	subagent_id: Schema.optionalKey(ResourceId),
})
export type ToolResult = typeof ToolResult.Type

export const ToolEvent = Schema.Union([ToolUse, ToolResult])
export type ToolEvent = typeof ToolEvent.Type

export const Unattended = Schema.Struct({
	custom_tools: Schema.Literals(["refuse", "wait"]),
	// Earlier unattended Sessions refused approvals without storing a policy.
	approvals: Schema.optionalKey(Schema.Literals(["refuse", "wait"])),
})
export type Unattended = typeof Unattended.Type
