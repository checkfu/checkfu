import { AgentTools, McpServerName, McpServerUrl } from "./ProtocolSchemas.ts"
import type { AgentTool, EnvironmentNetworking, OpenApiToolset } from "./ProtocolSchemas.ts"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export type { AgentTool, CustomTool } from "./ProtocolSchemas.ts"

/** Select an approval without letting a family rule enable a tool or make it safe to replay. */
export const connectorRules = <
	Config extends {
		readonly name: string
		readonly match?: "prefix" | "exclude"
		readonly permission_policy?: { readonly type: string }
	},
>(
	configs: ReadonlyArray<Config> | undefined,
	name: string,
) => {
	let exact: Config | undefined
	let prefix: Config | undefined
	let exclusion: Config | undefined
	for (const config of configs ?? []) {
		if (config.match === "prefix") {
			if (name.startsWith(config.name) && (!prefix || prefix.name.length < config.name.length)) {
				prefix = config
			}
		} else if (config.name === name) {
			if (config.match === "exclude") {
				exclusion = config
			} else {
				exact ??= config
			}
		}
	}
	const rule = exact?.permission_policy === undefined ? (exclusion ?? prefix) : exact
	return { exact, rule }
}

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
	connect: Schema.optionalKey(
		Schema.String.check(Schema.isMinLength(1)).annotate({
			description:
				"The catalog service the person in the session's chat conversation can connect to give this API their account.",
		}),
	),
})
export type McpServerBinding = typeof McpServerBinding.Type

const readTools = Schema.decodeOption(Schema.fromJsonString(AgentTools))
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
