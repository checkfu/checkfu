import { connectors } from "@checkfu/integrations/connectors"

const catalogUrls = new Set(
	Object.values(connectors).flatMap(({ mcp }) =>
		mcp.url.includes("{") || !URL.canParse(mcp.url) ? [] : [new URL(mcp.url).href],
	),
)

/** Whether an MCP server URL is exactly the address of an MCP server in the curated catalog. */
export const isCatalogMcpServer = ({ url }: { readonly url: string }): boolean =>
	URL.canParse(url) && catalogUrls.has(new URL(url).href)
