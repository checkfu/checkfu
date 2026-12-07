import { MAX_TOOL_LIST_BYTES, MCP_LIST_TIMEOUT_MS, mcpCallScope } from "@checkfu/harnesses/mcp"
import * as Effect from "effect/Effect"
import { oauthEndpoint } from "./OAuthHttp.ts"
import { makeMcpNetwork } from "./McpDestination.ts"

export const listPublicMcpTools = (url: string, network: typeof fetch) =>
	Effect.promise(async (signal) => {
		const target = oauthEndpoint(url).href
		const { makeMcpCaller } = await import("@checkfu/harnesses/mcp-client")
		const client = makeMcpCaller({ capacity: 1, fetch: makeMcpNetwork(network, false) })
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(MCP_LIST_TIMEOUT_MS)])
		try {
			return await client.list(
				target,
				{ url: target, exit: () => ({ headers: [], secrets: [] }) },
				mcpCallScope(0, MAX_TOOL_LIST_BYTES, deadline),
			)
		} finally {
			await client.drop(() => true)
		}
	})
