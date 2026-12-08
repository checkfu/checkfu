import { preset as github } from "@checkfu/integrations/connectors/github"
import { preset as linear } from "@checkfu/integrations/connectors/linear"
import { preset as notion } from "@checkfu/integrations/connectors/notion"
import { hrefWith, withAnchor } from "./effect-ui/Navigation.ts"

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

export const mcpAccountSetupHref = (vault: string | undefined, server: string) => {
	const connector = mcpConnectors.find(([, entry]) => entry.mcp.url === server)?.[0]
	const url = URL.canParse(server) ? new URL(server) : undefined
	const preset =
		connector === undefined &&
		url !== undefined &&
		url.protocol === "https:" &&
		url.username === "" &&
		url.password === "" &&
		url.search === "" &&
		url.hash === ""
			? url.href
			: undefined
	const setup = { connector, server: preset }
	return vault === undefined
		? hrefWith("/vaults/new", setup)
		: withAnchor(hrefWith(`/vaults/${encodeURIComponent(vault)}`, setup), "vault-credentials")
}
