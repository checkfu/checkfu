import { startFakeMcpServer } from "./FakeMcpServer.ts"
import type { FakeMcpServer } from "./FakeMcpServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import type { startPiSessionStack } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

export type StaticMcpStack = Awaited<ReturnType<typeof startPiSessionStack>>

export interface StaticMcpFixture {
	readonly agent: string
	readonly vault: string
	readonly credential: string
	readonly token: string
	readonly upstream: FakeMcpServer
	readonly api: ReturnType<typeof piSessionHelpers>
}

export const withStaticMcpServer = async (
	{ worker, environmentId }: StaticMcpStack,
	run: (fixture: StaticMcpFixture) => Promise<void>,
) => {
	const token = `fixture-static/${crypto.randomUUID()}+"&~`
	const upstream = await startFakeMcpServer([token], { stateful: true })
	try {
		const api = piSessionHelpers({
			baseUrl: () => worker.baseUrl,
			agentId: () => "",
			environmentId: () => environmentId,
		})
		const agent = await api.createResource("/v1/agents", {
			name: "Reading list helper",
			model: TEST_MODEL,
			mcp_servers: [{ type: "url", name: "reading", url: upstream.url }],
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "reading",
					default_config: { permission_policy: { type: "always_allow" } },
				},
			],
		})
		const vault = await api.createResource("/v1/vaults", { display_name: "Reading list access" })
		const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
			display_name: "Reading list token",
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [upstream.url] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token,
			},
		})
		await run({ agent: agent.id, vault: vault.id, credential: credential.id, token, upstream, api })
	} finally {
		await upstream.close()
	}
}
