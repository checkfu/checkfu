import { expect } from "vitest"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import type { startPiSessionStack } from "./PiSessionStack.ts"

type Stack = Awaited<ReturnType<typeof startPiSessionStack>>

export interface StaticMcpConnection {
	readonly agent: string
	readonly vault: string
	readonly credential: string
}

interface RevocationDriver {
	readonly session: string
	readonly target: "vault" | "credential"
	readonly send: (prompt: string) => Promise<void>
	readonly archive: () => Promise<void>
	readonly visibleReply?: (text: string) => Promise<void>
}

export const withStaticMcpConnection = async (
	{ worker, fakeOpenAI: model, environmentId }: Stack,
	run: (
		connection: StaticMcpConnection,
		api: ReturnType<typeof piSessionHelpers>,
		verify: (driver: RevocationDriver) => Promise<void>,
	) => Promise<void>,
) => {
	const token = `fixture-static-${crypto.randomUUID()}`
	const upstream = await startFakeMcpServer([token], { stateful: true })
	try {
		const api = piSessionHelpers({
			baseUrl: () => worker.baseUrl,
			agentId: () => "",
			environmentId: () => environmentId,
		})
		const agent = await api.createResource("/v1/agents", {
			name: "Reading list helper",
			model: "gpt-4o-mini",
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
		model.setHandler((request) => {
			const output = request.toolOutputs.at(-1)
			if (output !== undefined) {
				return { kind: "reply", text: output }
			}
			const input = JSON.stringify({ text: request.lastUserText })
			return {
				kind: "tool_call",
				name: "codemode",
				arguments: {
					code: `try { return await tools.mcp__reading__echo(${input}) } catch (error) { return String(error) }`,
				},
			}
		})
		await run(
			{ agent: agent.id, vault: vault.id, credential: credential.id },
			api,
			async (driver) => {
				const path = `/v1/vaults/${vault.id}`
				const archived = driver.target === "vault" ? path : `${path}/credentials/${credential.id}`
				await api.waitForSession(
					driver.session,
					(state) => state.status === "idle" && state.turn === 0,
				)
				const binding = await api.apiJson(`/v1/sessions/${driver.session}`)
				expect(binding).toMatchObject({
					status: 200,
					body: {
						mcp_server_credentials: [
							{
								mcp_server_name: "reading",
								credential_id: credential.id,
							},
						],
					},
				})
				const turn = async (number: number, prompt: string) => {
					await driver.send(prompt)
					await api.waitForSession(
						driver.session,
						(state) => state.status === "idle" && state.turn === number,
						60_000,
					)
					const events = await api.listAllEvents(driver.session)
					expect(JSON.stringify(events)).not.toContain(token)
					const replies = events.filter(({ type }) => type === "agent.message")
					expect(replies).toHaveLength(number)
					return replies.at(-1)?.content?.[0]?.text ?? ""
				}

				const first = "Read the first title."
				const answer = `echo:${first}`
				expect(await turn(1, first)).toContain(answer)
				await driver.visibleReply?.(answer)
				expect(upstream.calls).toMatchObject([{ tool: "echo", token, arguments: { text: first } }])
				await driver.archive()
				await expect
					.poll(async () => {
						const result = await api.apiJson<{ readonly archived_at: string | null }>(archived)
						return result.status === 200 && typeof result.body.archived_at === "string"
					})
					.toBe(true)
				const requestsBefore = upstream.tokens.length
				const second = "Read the next title."
				const reply = await turn(2, second)
				const refusal = "archived or deleted"
				expect(reply).toContain(refusal)
				await driver.visibleReply?.(refusal)
				expect(reply).not.toContain(`echo:${second}`)
				expect(upstream.tokens).toHaveLength(requestsBefore)
				expect(upstream.calls).toHaveLength(1)
			},
		)
	} finally {
		await upstream.close()
	}
}
