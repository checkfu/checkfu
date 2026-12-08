import { hrefWith, withAnchor } from "./effect-ui/Navigation.ts"
import { mcpConnectors } from "./mcp-connectors.ts"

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
