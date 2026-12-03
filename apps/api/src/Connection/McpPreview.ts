import { McpServerUrl } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))

export const McpPreviewRequest = Schema.Struct({
	vault_id: Id,
	credential_id: Id,
	server_url: McpServerUrl,
})
export type McpPreviewRequest = typeof McpPreviewRequest.Type

export const McpPreview = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("listed"),
		tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
	}),
	Schema.Struct({
		status: Schema.Literals(["invalid_server", "sign_in_required", "too_large", "unavailable"]),
	}),
])
export type McpPreview = typeof McpPreview.Type
