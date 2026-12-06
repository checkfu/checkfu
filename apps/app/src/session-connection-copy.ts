import type { JsonSession } from "@checkfu/sdk/client"
import { checkfu, withSignal } from "./api.ts"
import { findServers } from "./effect-ui/WorkspaceCredentials.ts"
import { hasSessionToolOverrides } from "./session-summary.ts"

export async function savedAgentBindings(
	{ agent, overrides, mcp_server_credentials: bindings }: JsonSession,
	signal?: AbortSignal,
) {
	if (bindings.length === 0 || !hasSessionToolOverrides(overrides)) {
		return bindings
	}
	const saved = await checkfu.agents.retrieve(agent.id, {
		version: agent.version,
		...withSignal(signal),
	})
	const original = new Map(findServers(saved).map((server) => [server.name, server]))
	const configured = new Map(
		findServers({
			mcp_servers: overrides?.mcp_servers ?? saved.mcp_servers,
			tools: overrides?.tools ?? saved.tools,
		}).map((server) => [server.name, server]),
	)
	return bindings.filter(({ mcp_server_name: name }) => {
		const source = configured.get(name)
		const pinned = original.get(name)
		return pinned !== undefined && source?.type === pinned.type && source.url === pinned.url
	})
}
