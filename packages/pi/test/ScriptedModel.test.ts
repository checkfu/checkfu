import type { Context } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import {
	makeScriptedDirectiveModels,
	parseScriptedDirectives,
} from "../src/Testing/ScriptedModel.ts"

const resolveTestModel = () => {
	const models = makeScriptedDirectiveModels()
	const model = models.getModel("openai", "gpt-4.1")
	if (model === undefined) {
		throw new Error("Expected openai/gpt-4.1 in test model catalog.")
	}
	return { models, model }
}

describe("parseScriptedDirectives", () => {
	it("parses call, parallel, delay, cost, and reply directives including nested JSON arrays", () => {
		const parsed = parseScriptedDirectives(
			'[delay:25] [cost:0.0025] [call:web_search {"query":"checkfu","tags":["a","b"]}] [reply:final answer]',
		)
		expect(parsed).toEqual({
			delayMs: 25,
			costUsd: 0.0025,
			calls: [{ name: "web_search", arguments: { query: "checkfu", tags: ["a", "b"] } }],
			reply: "final answer",
		})

		const parallel = parseScriptedDirectives('[parallel:toolA {"x":1,"sep":"a;b"}; toolB {"y":2}]')
		expect(parallel.calls).toEqual([
			{ name: "toolA", arguments: { x: 1, sep: "a;b" } },
			{ name: "toolB", arguments: { y: 2 } },
		])
	})
})

describe("makeScriptedDirectiveModels", () => {
	it("returns exact reply text and attaches exact USD cost", async () => {
		const { models, model } = resolveTestModel()
		const context: Context = {
			messages: [{ role: "user", content: "[cost:0.0025] [reply:hello world]", timestamp: 0 }],
		}

		const response = await models.complete(model, context)
		expect(response.stopReason).toBe("stop")
		expect(response.content).toEqual([{ type: "text", text: "hello world" }])
		expect(response.usage.cost.total).toBe(0.0025)
		expect(response.usage.cost.totalFromProvider).toBe(true)
	})

	it("drives single tool call and summarizes tool result on follow-up turn", async () => {
		const { models, model } = resolveTestModel()
		const firstTurn: Context = {
			messages: [
				{ role: "user", content: '[call:web_fetch {"url":"https://example.com"}]', timestamp: 0 },
			],
		}

		const toolTurn = await models.complete(model, firstTurn)
		expect(toolTurn.stopReason).toBe("toolUse")
		expect(toolTurn.content).toEqual([
			{
				type: "toolCall",
				id: "scripted_call_1",
				name: "web_fetch",
				arguments: { url: "https://example.com" },
			},
		])

		const secondTurn: Context = {
			messages: [
				...firstTurn.messages,
				toolTurn,
				{
					role: "toolResult",
					toolCallId: "scripted_call_1",
					toolName: "web_fetch",
					content: [{ type: "text", text: "Example Domain" }],
					isError: false,
					timestamp: 1,
				},
			],
		}

		const finalTurn = await models.complete(model, secondTurn)
		expect(finalTurn.stopReason).toBe("stop")
		expect(finalTurn.content).toEqual([{ type: "text", text: "web_fetch: Example Domain" }])
	})

	it("emits multiple parallel tool calls and summarizes all tool results", async () => {
		const { models, model } = resolveTestModel()
		const firstTurn: Context = {
			messages: [
				{ role: "user", content: '[parallel:toolA {"x":1}; toolB {"y":2}]', timestamp: 0 },
			],
		}

		const toolTurn = await models.complete(model, firstTurn)
		expect(toolTurn.stopReason).toBe("toolUse")
		expect(toolTurn.content).toEqual([
			{ type: "toolCall", id: "scripted_call_1", name: "toolA", arguments: { x: 1 } },
			{ type: "toolCall", id: "scripted_call_2", name: "toolB", arguments: { y: 2 } },
		])

		const followUp: Context = {
			messages: [
				...firstTurn.messages,
				toolTurn,
				{
					role: "toolResult",
					toolCallId: "scripted_call_1",
					toolName: "toolA",
					content: [{ type: "text", text: "alpha" }],
					isError: false,
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "scripted_call_2",
					toolName: "toolB",
					content: [{ type: "text", text: "beta" }],
					isError: false,
					timestamp: 2,
				},
			],
		}

		const finalTurn = await models.complete(model, followUp)
		expect(finalTurn.stopReason).toBe("stop")
		expect(finalTurn.content).toEqual([{ type: "text", text: "toolA: alpha\ntoolB: beta" }])
	})

	it("waits for delay and respects AbortSignal", async () => {
		const { models, model } = resolveTestModel()
		const controller = new AbortController()
		const startedAt = performance.now()
		setTimeout(() => controller.abort(), 20)

		const aborted = await models.complete(
			model,
			{
				messages: [{ role: "user", content: "[delay:5000] [reply:never]", timestamp: 0 }],
			},
			{ signal: controller.signal },
		)
		const elapsed = performance.now() - startedAt
		expect(aborted.stopReason).toBe("aborted")
		expect(elapsed).toBeLessThan(1000)

		const completed = await models.complete(model, {
			messages: [{ role: "user", content: "[delay:15] [reply:ready]", timestamp: 0 }],
		})
		expect(completed.stopReason).toBe("stop")
		expect(completed.content).toEqual([{ type: "text", text: "ready" }])
	})
})
