import { MAX_MCP_TOOL_NAME_LENGTH, McpServerUrl } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))

const ToolName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MCP_TOOL_NAME_LENGTH),
)
const Target = {
	server_url: McpServerUrl,
	tool_name: Schema.optionalKey(ToolName),
}
export const McpPreviewRequest = Schema.Union([
	Schema.Struct({ ...Target, vault_id: Id, credential_id: Id }),
	Schema.Struct({ ...Target, access: Schema.Literal("public") }),
])
export type McpPreviewRequest = typeof McpPreviewRequest.Type

export const McpPreview = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("listed"),
		catalog: Schema.Boolean,
		tools: Schema.Array(
			Schema.Struct({
				name: Schema.String,
				description: Schema.String,
				effect: Schema.Literals(["read", "write", "destructive"]),
			}),
		),
	}),
	Schema.Struct({
		status: Schema.Literal("schema"),
		name: ToolName,
		input_schema: Schema.JsonObject,
		output_schema: Schema.optionalKey(Schema.JsonObject),
	}),
	Schema.Struct({
		status: Schema.Literals([
			"invalid_server",
			"sign_in_required",
			"oauth_tokens_required",
			"too_large",
			"unavailable",
			"schema_unavailable",
		]),
	}),
])
export type McpPreview = typeof McpPreview.Type
