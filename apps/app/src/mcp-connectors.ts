import { preset as github } from "@checkfu/integrations/connectors/github"
import { preset as linear } from "@checkfu/integrations/connectors/linear"
import { preset as notion } from "@checkfu/integrations/connectors/notion"

export const mcpConnectors = [
	["github", github],
	["linear", linear],
	["notion", notion],
] as const

export const mcpConnector = (id: string | undefined) =>
	mcpConnectors.find(([key]) => key === id)?.[1]

type ConnectorPreset = { readonly mcp: { readonly auth: ReadonlyArray<"bearer" | "oauth"> } }

export const hasMcpBearer = ({ mcp }: ConnectorPreset) => mcp.auth.includes("bearer")
export const hasMcpOAuth = ({ mcp }: ConnectorPreset) => mcp.auth.includes("oauth")

export const defaultMcpOAuthScopes = (url: string): string => (url === linear.mcp.url ? "read" : "")
