import { SESSION_AUTOMATION_MCP_SERVER } from "@checkfu/sdk/AgentInput"
import type { McpServer } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const SESSION_AUTOMATION_MCP_MAX_BODY = 128 * 1024
export const { name: SESSION_AUTOMATION_MCP_NAME, url: SESSION_AUTOMATION_MCP_URL } =
	SESSION_AUTOMATION_MCP_SERVER
const sessionAutomationHost = new URL(SESSION_AUTOMATION_MCP_URL).hostname

export const isSessionAutomationAddress = (url: string): boolean =>
	URL.canParse(url) &&
	new URL(url).hostname.toLowerCase().replace(/\.$/u, "") === sessionAutomationHost

export const isSessionAutomationConnector = ({ name, url }: McpServer): boolean =>
	name === SESSION_AUTOMATION_MCP_NAME &&
	URL.canParse(url) &&
	new URL(url).href === SESSION_AUTOMATION_MCP_URL

export const SessionAutomationMcpReply = Schema.Struct({
	status: Schema.Int,
	body: Schema.NullOr(Schema.String),
})
export type SessionAutomationMcpReply = typeof SessionAutomationMcpReply.Type
