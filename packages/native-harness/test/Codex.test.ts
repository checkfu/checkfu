import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { startFakeOpenAIResponsesServer } from "../../../apps/api/test/workerd/FakeOpenAIResponsesServer.ts"
import { runCodexStep } from "../src/Codex.ts"
import type { CodexStepRequest } from "../src/Codex.ts"

const toolName = "mcp__orders__lookup_order"
const callId = "call_checkfu_order"
const token = "test-codex-route-token"
const receipt = "CHECKFU_ORDER_927"
const input = "Find the receipt for order 42."
const argumentsOfCall = { order: "42" }

await it(
	"continues Codex with a retained tool result in a new App Server process",
	{ timeout: 60_000 },
	async () => {
		const provider = await startFakeOpenAIResponsesServer(({ body, toolNames }) => {
			const name = toolNames.find((name) => /^cf\d+_mcp__orders__lookup_order$/u.test(name))
			assert.ok(name !== undefined)
			return JSON.stringify(body["input"]).includes(receipt)
				? { kind: "reply", text: `Received ${receipt}.` }
				: { kind: "tool_call", name, arguments: argumentsOfCall, callId }
		})
		const cwd = await mkdtemp(join(tmpdir(), "checkfu-codex-test-"))
		try {
			const request = {
				cwd,
				model: "gpt-5.4",
				instructions: "Use the Checkfu order lookup tool.",
				input,
				history: [
					{ role: "user", text: "We are discussing today's order receipts." },
					{ role: "assistant", text: "I am ready to check them." },
				],
				tools: [
					{
						name: toolName,
						description: "Ask the owner for the specified order receipt.",
						parameters: {
							type: "object",
							properties: { order: { type: "string" } },
							required: ["order"],
							additionalProperties: false,
						},
					},
				],
				relay: { origin: provider.baseUrl, token },
				signal: AbortSignal.timeout(45_000),
			} satisfies Omit<CodexStepRequest, "results">
			const asked = await runCodexStep({ ...request, results: [] })
			assert.deepEqual(asked, {
				type: "tool_call",
				id: callId,
				name: toolName,
				arguments: argumentsOfCall,
			})
			assert.equal(provider.requests.length, 1)
			const reply = await runCodexStep({
				...request,
				results: [
					{ id: callId, name: toolName, arguments: argumentsOfCall, text: receipt, isError: false },
				],
			})
			assert.deepEqual(reply, { type: "reply", text: `Received ${receipt}.` })
			assert.equal(provider.requests.length, 2)
			const restored = provider.requests[1]
			assert.ok(restored !== undefined)
			assert.match(
				JSON.stringify(restored.body.input),
				new RegExp(`"call_id":"${callId}","output":"${receipt}"`),
			)
			assert.ok(restored.userTexts.includes(input))
			assert.ok(restored.assistantTexts.includes("I am ready to check them."))
			assert.deepEqual(
				provider.requests.map(({ authorization }) => authorization),
				[`Bearer ${token}`, `Bearer ${token}`],
			)
		} finally {
			await provider.close()
			await rm(cwd, { recursive: true, force: true })
		}
	},
)
