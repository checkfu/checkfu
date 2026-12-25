import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startGitHubEmulator } from "./GitHubEmulator.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"gives an agent a catalog service's action through the SDK and the call reaches the service",
	{ tags: ["acceptance"], timeout: 720_000 },
	async ({ signal }) => {
		const title = "Opened from a catalog action"
		const sent: Array<{ url: string | null; authorization: string | null }> = []
		const github = await startGitHubEmulator((request) => {
			sent.push({
				url: request.headers.get("x-fixture-provider-url"),
				authorization: request.headers.get("authorization"),
			})
		})
		const model = await startFakeOpenAIResponsesServer((request) => {
			switch (request.toolOutputs.length) {
				case 0:
					return { kind: "tool_call", name: "tool_search", arguments: { query: "create_issue" } }
				case 1:
					return {
						kind: "tool_call",
						name: "mcp__github__create_issue",
						arguments: { path: { owner: github.owner, repo: github.name }, body: { title } },
					}
				default:
					return { kind: "reply", text: "The issue is open." }
			}
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				oauthProviderUrl: github.baseUrl,
				oauthProviderOrigin: "https://api.github.com",
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const client = new Checkfu({ baseURL: baseUrl, apiKey: TEST_API_KEY })
			const { listAllEvents } = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const toolset = await client.catalogEntries.openapiDocument.retrieve("github", {
				action: "create_issue",
			})
			const agent = await client.agents.create({
				name: "Catalog issue opener",
				model: TEST_MODEL,
				tools: [{ ...toolset, default_config: { permission_policy: { type: "always_allow" } } }],
			})
			const [environment, vault] = await Promise.all([
				client.environments.create({ name: "Catalog issue workspace" }),
				client.vaults.create({ display_name: "Catalog issue credentials" }),
			])
			const credential = await client.vaults.credentials.create(vault.id, {
				auth: {
					type: "static_secret",
					token: github.token,
					scope: { match: "prefix", targets: ["https://api.github.com/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const session = await client.sessions.create({
				agent: agent.id,
				environment_id: environment.id,
				vault_ids: [vault.id],
				mcp_server_credentials: [{ mcp_server_name: toolset.name, credential_id: credential.id }],
				initial_events: [userMessage("Open an issue.")],
			})
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
							?.stop_reason?.type,
					{ timeout: 120_000 },
				)
				.toBe("end_turn")
			const events = await listAllEvents(session.id)
			expect(
				events.filter(({ type }) => type === "agent.mcp_tool_result"),
				JSON.stringify(events),
			).toMatchObject([{ is_error: false }])
			expect(sent).toEqual([
				{
					url: `https://api.github.com${github.repositoryPath}/issues`,
					authorization: `Bearer ${github.token}`,
				},
			])
			expect((await github.issues()).map((issue) => issue.title)).toContain(title)
			expect(JSON.stringify(events)).not.toContain(github.token)
		} finally {
			await worker?.stop()
			await Promise.all([model.close(), github.close()])
		}
	},
)
