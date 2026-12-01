import { expect } from "vitest"
import type { piSessionHelpers } from "./PiSessionStack.ts"
import { withStaticMcpServer } from "./StaticMcpFixture.ts"
import type { StaticMcpStack } from "./StaticMcpFixture.ts"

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
	stack: StaticMcpStack,
	run: (
		connection: StaticMcpConnection,
		api: ReturnType<typeof piSessionHelpers>,
		verify: (driver: RevocationDriver) => Promise<void>,
	) => Promise<void>,
) => {
	await withStaticMcpServer(stack, async ({ agent, vault, credential, token, upstream, api }) => {
		const model = stack.fakeOpenAI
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
		await run({ agent, vault, credential }, api, async (driver) => {
			const path = `/v1/vaults/${vault}`
			const archived = driver.target === "vault" ? path : `${path}/credentials/${credential}`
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
							credential_id: credential,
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
				.poll(
					async () => {
						const { status, body } = await api.apiJson<{ readonly archived_at: string | null }>(
							archived,
						)
						return { status, archived_at: body?.archived_at ?? null }
					},
					{ timeout: 10_000 },
				)
				.toEqual({ status: 200, archived_at: expect.any(String) as unknown })
			const requestsBefore = upstream.tokens.length
			const second = "Read the next title."
			const reply = await turn(2, second)
			const refusal = "archived or deleted"
			expect(reply).toContain(refusal)
			await driver.visibleReply?.(refusal)
			expect(reply).not.toContain(`echo:${second}`)
			expect(upstream.tokens).toHaveLength(requestsBefore)
			expect(upstream.calls).toHaveLength(1)
		})
	})
}
