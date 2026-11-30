import { isDeepStrictEqual } from "node:util"
import { expect } from "vitest"
import { withStaticMcpServer } from "./StaticMcpFixture.ts"
import type { StaticMcpFixture, StaticMcpStack } from "./StaticMcpFixture.ts"

interface DiscoveryDriver {
	readonly create: () => Promise<{ readonly id: string }>
	readonly send: (session: string, text: string) => Promise<void>
	readonly visibleReply?: (text: string) => Promise<void>
}

const prompt = "Review the reading list."
const echo = "mcp__reading__echo"

export const mcpToolDiscoveryJourney = (
	stack: StaticMcpStack,
	driverOf: (
		fixture: Pick<StaticMcpFixture, "agent" | "credential" | "api">,
	) => Promise<DiscoveryDriver>,
) =>
	withStaticMcpServer(stack, async ({ agent, credential, api, token, upstream }) => {
		const model = stack.fakeOpenAI
		model.setHandler(({ toolOutputs }) => {
			switch (toolOutputs.length) {
				case 0:
					return { kind: "tool_call", name: echo, arguments: { text: "Before discovery" } }
				case 1:
					return {
						kind: "tool_call",
						name: "codemode",
						arguments: { code: "return await tools.mcp__reading__leak({})" },
					}
				case 2:
					return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
				case 3:
					return { kind: "tool_call", name: echo, arguments: { text: prompt } }
				default:
					return { kind: "reply", text: toolOutputs[3] ?? "" }
			}
		})
		const before = model.requests.length
		const driver = await driverOf({ agent, credential, api })
		const session = await driver.create()
		await api.waitForSession(session.id, (state) => state.status === "idle" && state.turn === 0)
		await driver.send(session.id, prompt)
		await api.waitForSession(session.id, (state) => state.status === "idle" && state.turn === 1)

		expect(upstream.calls).toMatchObject([
			{ tool: "leak", token, arguments: {} },
			{ tool: "echo", token, arguments: { text: prompt } },
		])
		const outputs = model.requests.slice(before).at(-1)?.toolOutputs
		expect(outputs).toHaveLength(4)
		expect(outputs?.[1]).toContain("[redacted]")
		expect(outputs?.[2]).toContain(echo)
		expect(outputs?.[3]).toContain(`echo:${prompt}`)

		const events = await api.listAllEvents(session.id)
		const uses = events.filter(({ type }) => type === "agent.mcp_tool_use")
		const results = events.filter(({ type }) => type === "agent.mcp_tool_result")
		const refused = uses.find(({ input }) => isDeepStrictEqual(input, { text: "Before discovery" }))
		const executed = uses.find(({ input }) => isDeepStrictEqual(input, { text: prompt }))
		expect(refused?.tool_use_id).toBeDefined()
		expect(executed?.tool_use_id).toBeDefined()
		expect(results.find(({ tool_use_id }) => tool_use_id === refused?.tool_use_id)?.is_error).toBe(
			true,
		)
		expect(results.find(({ tool_use_id }) => tool_use_id === executed?.tool_use_id)?.is_error).toBe(
			false,
		)
		const replies = events.filter(({ type }) => type === "agent.message")
		expect(replies.at(-1)?.content?.[0]?.text).toContain(`echo:${prompt}`)
		const exposed = JSON.stringify({ events, outputs })
		for (const variant of [
			token,
			encodeURIComponent(token),
			new URLSearchParams({ token }).toString().slice(6),
			JSON.stringify(token).slice(1, -1),
		]) {
			expect(exposed).not.toContain(variant)
		}
		await driver.visibleReply?.(`echo:${prompt}`)
	})
