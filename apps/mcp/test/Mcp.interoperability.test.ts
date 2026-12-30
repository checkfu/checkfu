import { Checkfu } from "@checkfu/sdk"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { MCP_URL, TEST_API_KEY, makeTestServer } from "./helpers/McpHarness.ts"

const connected = async (fetch: typeof globalThis.fetch) => {
	const client = new Client(
		{ name: "independent-sdk-user", version: "1.0.0" },
		{ versionNegotiation: { mode: "auto" } },
	)
	await client.connect(
		new StreamableHTTPClientTransport(new URL(MCP_URL), {
			requestInit: { headers: { authorization: `Bearer ${TEST_API_KEY}` } },
			fetch,
		}),
	)
	return client
}

describe("Code Mode MCP interoperability with @modelcontextprotocol/client", () => {
	it.live(
		"downloads the original Artifact version after its MCP read exceeds the 200k-char tool limit",
		() =>
			Effect.gen(function* () {
				const { fetchWeb, apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const baseUrl = "https://api.test"
					const headers = { authorization: `Bearer ${TEST_API_KEY}` }
					const owner = new Checkfu({ baseURL: baseUrl, apiKey: TEST_API_KEY, fetch: apiFetch })
					const client = await connected(fetchWeb)
					try {
						const { tools } = await client.listTools()
						expect(tools.map((tool) => tool.name).toSorted()).toEqual([
							"delegate_task",
							"execute_read",
							"execute_write",
							"message",
							"search",
							"task_status",
						])

						const path = "notes/reading queue #1.bin"
						const original = new Uint8Array(150_000).fill(0xff)
						const artifact = await owner.artifacts.create({
							name: "Reading notes",
							files: [
								{ path, content: Buffer.from(original).toString("base64"), encoding: "base64" },
							],
						})
						const newer = await owner.artifacts.versions.create(artifact.id, {
							version: 1,
							files: [{ path, content: "A newer reading list." }],
						})
						expect(newer.version).toBe(2)

						const smallRead = await client.callTool({
							name: "execute_read",
							arguments: {
								calls: [
									{
										method: "GET",
										path: `/v1/artifacts/${artifact.id}/versions/2/file`,
										query: { file: path },
									},
								],
							},
						})
						expect(smallRead.isError).not.toBe(true)
						const smallResults = (
							smallRead.structuredContent as {
								readonly results: ReadonlyArray<{ readonly body: Readonly<Record<string, string>> }>
							}
						).results
						expect(smallResults[0]?.body).toMatchObject({
							path,
							encoding: "utf8",
							content: "A newer reading list.",
						})

						const oversizedRead = await client.callTool({
							name: "execute_read",
							arguments: {
								calls: [
									{
										method: "GET",
										path: `/v1/artifacts/${artifact.id}/versions/1/file`,
										query: { file: path },
									},
								],
							},
						})
						expect(oversizedRead.isError).toBe(true)
						expect(JSON.stringify(oversizedRead.content)).toContain(
							`/v1/artifacts/${artifact.id}/versions/1/content?file=${encodeURIComponent(path)}`,
						)

						const downloaded = await apiFetch(
							`${baseUrl}/v1/artifacts/${artifact.id}/versions/1/content?file=${encodeURIComponent(path)}`,
							{ headers },
						)
						expect(downloaded.status).toBe(200)
						expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(original)
						const endpoint = {
							method: "DELETE",
							path: `/v1/artifacts/${artifact.id}/delete_if_version`,
						}
						const remove = (version: string) =>
							client.callTool({
								name: "execute_write",
								arguments: {
									endpoints: [endpoint],
									calls: [{ ...endpoint, query: { expected_version: version } }],
								},
							})
						const stale = await remove("1")
						expect(stale.isError).toBe(true)
						expect(JSON.stringify(stale.content)).toContain("conflict_error")
						expect((await owner.artifacts.retrieve(artifact.id)).version).toBe(2)
						expect((await remove("2")).structuredContent).toMatchObject({
							results: [{ status: 200, body: { id: artifact.id, type: "artifact_deleted" } }],
						})
					} finally {
						await client.close()
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
	)

	it.live(
		"runs an end-to-end Agent + Environment + Session lifecycle through 3-tool Code Mode",
		() =>
			Effect.gen(function* () {
				const { fetchWeb } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = await connected(fetchWeb)
					try {
						const setup = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [
									{ method: "POST", path: "/v1/agents" },
									{ method: "POST", path: "/v1/environments" },
								],
								calls: [
									{
										method: "POST",
										path: "/v1/agents",
										idempotency_key: "interop-agent-1",
										body: { name: "Interop Agent", model: "claude-sonnet-4-6" },
									},
									{
										method: "POST",
										path: "/v1/environments",
										idempotency_key: "interop-env-1",
										body: { name: "Interop Env" },
									},
								],
							},
						})
						expect(setup.isError).not.toBe(true)
						const setupResults = (
							setup.structuredContent as {
								readonly results: ReadonlyArray<{
									readonly status: number
									readonly body: { readonly id: string }
								}>
							}
						).results
						const agentId = setupResults[0]?.body.id ?? ""
						const envId = setupResults[1]?.body.id ?? ""
						expect(agentId.startsWith("agent_")).toBe(true)
						expect(envId.startsWith("env_")).toBe(true)

						const delegated = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/coding_tasks" }],
								calls: [
									{
										method: "POST",
										path: "/v1/coding_tasks",
										idempotency_key: "interop-task-1",
										body: {
											agent: agentId,
											environment_id: envId,
											mode: "patch",
											repository: "https://github.com/acme/api",
											budget_micro_usd: 10_000,
											task: "Review the tests",
										},
									},
								],
							},
						})
						expect(delegated.isError).not.toBe(true)
						const taskId = (
							delegated.structuredContent as { results: Array<{ body: { id: string } }> }
						).results[0]?.body.id
						expect(taskId).toMatch(/^sess_/u)
						const read = await client.callTool({
							name: "execute_read",
							arguments: {
								calls: [
									{ method: "GET", path: "/v1/coding_tasks/" + taskId },
									{
										method: "GET",
										path: "/v1/coding_tasks/" + taskId + "/artifacts",
										query: { kind: "patch" },
									},
								],
							},
						})
						expect(read.isError).not.toBe(true)
						expect(read.structuredContent).toMatchObject({
							results: [
								{ status: 200, body: { branch: "checkfu/" + taskId } },
								{ status: 200, body: { data: [] } },
							],
						})
						const listed = await client.callTool({
							name: "execute_read",
							arguments: { calls: [{ method: "GET", path: "/v1/agents" }] },
						})
						expect(listed.isError).not.toBe(true)
						expect(JSON.stringify(listed.structuredContent)).toContain(agentId)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
	)

	it.live(
		"answers a message to an agent in one call, and continues the conversation with the same key",
		() =>
			Effect.gen(function* () {
				const { fetchWeb } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = await connected(fetchWeb)
					try {
						const setup = await client.callTool({
							name: "execute_write",
							arguments: {
								endpoints: [{ method: "POST", path: "/v1/agents" }],
								calls: [
									{
										method: "POST",
										path: "/v1/agents",
										body: { name: "Message Agent", model: "claude-sonnet-4-6" },
									},
								],
							},
						})
						const agentId = (
							setup.structuredContent as {
								readonly results: ReadonlyArray<{ readonly body: { readonly id: string } }>
							}
						).results[0]?.body.id
						const message = async (input: string, actor?: string, idempotency_key?: string) => {
							const answered = await client.callTool({
								name: "message",
								arguments: { agent_id: agentId, input, key: "thread-1", actor, idempotency_key },
							})
							expect(answered.isError).not.toBe(true)
							return answered.structuredContent as {
								readonly session_id: string
								readonly run_id: string
								readonly status: string
								readonly text: string | null
							}
						}
						const first = await message("Hello")
						expect(first).toMatchObject({ status: "completed", text: "Echo: Hello" })
						const second = await message("Again")
						expect(second).toMatchObject({
							session_id: first.session_id,
							status: "completed",
							text: "Echo: Again",
						})
						const once = await message("Once", undefined, "message-once-1")
						expect(once.text).toBe("Echo: Once")
						expect(await message("Once", undefined, "message-once-1")).toEqual(once)
						const { session_id, run_id } = await message("For Bob", "bob")
						const run = await client.callTool({
							name: "execute_read",
							arguments: {
								calls: [{ method: "GET", path: `/v1/sessions/${session_id}/runs/${run_id}` }],
							},
						})
						expect(run.structuredContent).toMatchObject({ results: [{ body: { actor: "bob" } }] })
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
	)
})
