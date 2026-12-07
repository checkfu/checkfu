import { connectors } from "@checkfu/integrations/connectors"
import type { ConnectorDefinition } from "@checkfu/integrations/connectors"

export const mcpConnectors = [
	["github", connectors.github],
	["linear", connectors.linear],
	["notion", connectors.notion],
] as const

export const mcpConnector = (id: string | undefined) =>
	mcpConnectors.find(([key]) => key === id)?.[1]

export const hasMcpBearer = ({ mcp, credentials }: ConnectorDefinition) =>
	mcp.accepts?.some(
		({ credential, send }) =>
			credentials[credential]?.type === "secret" &&
			send !== undefined &&
			"header" in send &&
			send.header.toLowerCase() === "authorization" &&
			send.value === "Bearer {token}",
	) ?? false

export const hasMcpOAuth = ({ mcp, credentials }: ConnectorDefinition) =>
	mcp.accepts?.some(({ credential }) => credentials[credential]?.type === "oauth_discovered") ??
	false

export const defaultMcpOAuthScopes = (url: string): string =>
	url === connectors.linear.mcp.url ? "read" : ""
