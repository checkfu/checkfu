import { expect, it } from "vitest"
import { hasMcpBearer, hasMcpOAuth, mcpConnectors } from "../src/mcp-connectors.ts"
import { mcpPresets } from "./helpers/McpPresets.ts"

it("covers every advertised MCP connector authorization mode", () => {
	expect(mcpPresets.map(({ id, auth }) => `${id}/${auth}`).sort()).toEqual(
		mcpConnectors
			.flatMap(([id, connector]) => [
				...(hasMcpBearer(connector) ? [`${id}/bearer`] : []),
				...(hasMcpOAuth(connector) ? [`${id}/oauth`] : []),
			])
			.sort(),
	)
})
