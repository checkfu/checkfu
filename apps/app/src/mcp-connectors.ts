import { connectors } from "@checkfu/integrations/connectors"
import type { ConnectorDefinition } from "@checkfu/integrations/connectors"

export const mcpConnectors: ReadonlyArray<readonly [string, ConnectorDefinition]> =
	Object.entries(connectors)

export const mcpConnector = (id: string | undefined): ConnectorDefinition | undefined =>
	mcpConnectors.find(([key]) => key === id)?.[1]

export const defaultMcpOAuthScopes = (url: string): string =>
	mcpConnectors.find(([, entry]) => entry.mcp.url === url)?.[1].mcp.oauthDefaultScopes?.join(" ") ??
	""
