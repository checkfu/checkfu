import assert from "node:assert/strict"
import { open } from "node:fs/promises"
import { parseArgs } from "node:util"
import Checkfu, { secret } from "@checkfu/sdk"
import { CredentialId, VaultId } from "@checkfu/sdk/Schemas"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { sleep, startAlchemyDev, TEST_API_KEY } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const { values } = parseArgs({
	options: { "config-out": { type: "string" }, smoke: { type: "boolean" } },
})
const configOut = values["config-out"]
const smoke = values.smoke === true
assert.ok(
	configOut !== "" && (smoke || configOut !== undefined),
	"Usage: bun run apps/api/test/workerd/StaticMcpPilot.ts --config-out PATH [--smoke], or --smoke alone",
)

const report = (type: "ready" | "calls" | "smoke_pass" | "stopped", upstreamToolCalls: number) => {
	process.stdout.write(JSON.stringify({ type, upstream_tool_calls: upstreamToolCalls }) + "\n")
}

const shutdown = new AbortController()
const stop = () => shutdown.abort()
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
const upstreamToken = `fixture-static-${crypto.randomUUID()}`
const toolName = "mcp__reading__echo"
const upstream = await startFakeMcpServer([upstreamToken], {
	stateful: true,
	modern: true,
	onToolCall: (count) => report("calls", count),
})
try {
	const openAI = await startFakeOpenAIResponsesServer((request) => {
		const echoOutput = request.toolOutputs.find((output) => output.startsWith("echo:"))
		if (echoOutput !== undefined) {
			return { kind: "reply", text: echoOutput }
		}
		if (request.toolNames.includes(toolName)) {
			return {
				kind: "tool_call",
				callId: "reading-echo",
				name: toolName,
				arguments: { text: request.lastUserText },
			}
		}
		if (request.toolNames.includes("tool_search") && request.toolOutputs.length === 0) {
			return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
		}
		return { kind: "http_error", status: 500, message: "Missing reading echo tool" }
	})
	try {
		const worker = await startAlchemyDev(openAI.baseUrl, "http://127.0.0.1:1", undefined, {
			fixture: {
				config: "apps/api/test/workerd/StaticMcpPilot.stack.ts",
				stack: "StaticMcpPilot",
				worker: "ApiWorker",
				harness: true,
			},
			signal: shutdown.signal,
		})
		try {
			const client = new Checkfu({
				baseURL: worker.baseUrl,
				apiKey: TEST_API_KEY,
				allowInsecureHttp: true,
			})
			try {
				const agent = await client.agents.create({
					name: "Synthetic reading echo",
					model: TEST_MODEL,
					mcp_servers: [{ type: "url", name: "reading", url: upstream.url }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "reading",
							default_config: { enabled: false },
							configs: [{ name: "echo", enabled: true, permission_policy: { type: "always_ask" } }],
						},
					],
				})
				const environment = await client.environments.create({
					name: "Static echo pilot",
				})
				const vault = await client.vaults.create({
					display_name: "Synthetic reading fixture",
				})
				const credential = await client.vaults.credentials.create(vault.id, {
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [upstream.url] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: secret(upstreamToken),
					},
				})
				const binding = {
					agent: { type: "agent", id: agent.id, version: agent.version } as const,
					environment_id: environment.id,
					vault_ids: [VaultId.make(vault.id)],
					mcp_server_credentials: [
						{ mcp_server_name: "reading", credential_id: CredentialId.make(credential.id) },
					],
				}
				const text = "static-mcp-pilot"
				if (configOut !== undefined) {
					const file = await open(configOut, "wx", 0o600)
					try {
						await file.chmod(0o600)
						await file.writeFile(
							JSON.stringify({
								base_url: worker.baseUrl,
								api_key: TEST_API_KEY,
								session: binding,
								capability: { server: "reading", tool: "echo", input: { text } },
								expected: `echo:${text}`,
							}) + "\n",
						)
					} finally {
						await file.close()
					}
				}
				report("ready", upstream.calls.length)
				if (!smoke) {
					if (!shutdown.signal.aborted) {
						await new Promise<void>((resolve) => {
							shutdown.signal.addEventListener("abort", () => resolve(), { once: true })
						})
					}
				} else {
					const session = await client.sessions.create({
						...binding,
						initial_events: [{ type: "user.message", content: [{ type: "text", text }] }],
					})
					const deadline = AbortSignal.any([shutdown.signal, AbortSignal.timeout(60_000)])
					const waitFor = async <T>(read: () => Promise<T | undefined>): Promise<T> => {
						for (;;) {
							deadline.throwIfAborted()
							const value = await read()
							if (value !== undefined) {
								return value
							}
							await sleep(100)
						}
					}
					const history = async () => (await client.sessions.events.list(session.id)).data
					const call = await waitFor(async () => {
						const events = await history()
						const paused = events.some(
							(event) =>
								event.type === "session.status_idle" &&
								event.stop_reason.type === "requires_action",
						)
						return paused ? events.find((event) => event.type === "agent.mcp_tool_use") : undefined
					})
					assert.equal(call.mcp_server_name, "reading")
					assert.equal(call.name, "echo")
					assert.deepEqual(call.input, { text })
					assert.equal(upstream.calls.length, 0)
					await client.sessions.events.send(session.id, {
						events: [
							{ type: "user.tool_confirmation", tool_use_id: call.tool_use_id, result: "allow" },
						],
					})
					const result = await waitFor(async () =>
						(await history())
							.filter((event) => event.type === "agent.mcp_tool_result")
							.find((event) => event.tool_use_id === call.tool_use_id),
					)
					assert.equal(result.is_error, false)
					assert.deepEqual(result.content, [{ type: "text", text: `echo:${text}` }])
					assert.equal(upstream.calls.length, 1)
					assert.equal(upstream.calls[0]?.token, upstreamToken)
					assert.ok(!JSON.stringify(await history()).includes(upstreamToken))
					report("smoke_pass", upstream.calls.length)
				}
			} finally {
				await client.close()
			}
		} finally {
			await worker.stop()
		}
	} finally {
		await openAI.close()
	}
} finally {
	await upstream.close()
	process.off("SIGINT", stop)
	process.off("SIGTERM", stop)
	report("stopped", upstream.calls.length)
}
