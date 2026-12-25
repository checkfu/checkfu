import { AgentTools, McpServerName, McpServerUrl } from "./ProtocolSchemas.ts"
import type { AgentTool, EnvironmentNetworking, OpenApiToolset } from "./ProtocolSchemas.ts"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export type { AgentTool, CustomTool } from "./ProtocolSchemas.ts"

export const MAX_AGENT_TOOLS_TEXT_LENGTH = 200_000
export const AgentToolsText = Schema.String.check(Schema.isMaxLength(MAX_AGENT_TOOLS_TEXT_LENGTH))

export const McpServerBinding = Schema.Struct({
	name: McpServerName,
	url: McpServerUrl,
	credential_id: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
	vault_id: Schema.NullOr(Schema.String.check(Schema.isMinLength(1))),
	catalog: Schema.Boolean.annotate({
		description:
			"Whether the host matched url to an MCP server of the curated catalog, whose tool annotations it trusts.",
	}),
	caller_token: Schema.optionalKey(Schema.Literal(true)),
	views: Schema.optionalKey(
		Schema.Literal(true).annotate({
			description:
				"The session's client shows views, so the server is told so and its views are passed on.",
		}),
	),
	connect: Schema.optionalKey(
		Schema.String.check(Schema.isMinLength(1)).annotate({
			description:
				"The catalog service the person in the session's chat conversation can connect to give this API their account.",
		}),
	),
})
export type McpServerBinding = typeof McpServerBinding.Type

const readTools = Schema.decodeOption(Schema.fromJsonString(AgentTools))
export const canReadAgentTools = (text: string): boolean => Option.isSome(readTools(text))
export const decodeAgentTools = (text: string): ReadonlyArray<AgentTool> =>
	Option.getOrElse(readTools(text), () => [])

export { MAX_MCP_SERVERS } from "./ProtocolSchemas.ts"
export type { OpenApiToolset } from "./ProtocolSchemas.ts"

export const mcpHostAllowed = (
	networking: EnvironmentNetworking | null | undefined,
	host: string,
): boolean =>
	networking === null ||
	networking === undefined ||
	networking.type === "unrestricted" ||
	networking.allow_mcp_servers ||
	networking.allowed_hosts.some((allowed) => allowed.toLowerCase() === host.toLowerCase())

export const openApiToolsets = (tools: ReadonlyArray<AgentTool>): ReadonlyArray<OpenApiToolset> =>
	tools.filter((tool): tool is OpenApiToolset => tool.type === "openapi_toolset")
