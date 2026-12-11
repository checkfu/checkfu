import { describe, expect, it } from "vitest"
import { defineTool, isLocalToolJsonObject, runWithLocalTools } from "../src/LocalTools.ts"
import type {
	LocalToolEvent,
	LocalToolOutgoingEvent,
	LocalToolSessionClient,
} from "../src/LocalTools.ts"

describe("SDK local tools over requires_action (defineTool + runWithLocalTools)", () => {
	it("executes local tools on agent.custom_tool_use pauses and resumes until end_turn", async () => {
		const sentEvents: Array<LocalToolOutgoingEvent> = []
		const timeline: Array<LocalToolEvent> = []
		let seq = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				sentEvents.push(event)
				if (event.type === "user.message") {
					timeline.push(
						{
							id: "call_add",
							seq: (seq += 1),
							type: "agent.custom_tool_use",
							name: "add_numbers",
							input: { a: 19, b: 23 },
						},
						{
							id: "idle_pause",
							seq: (seq += 1),
							type: "session.status_idle",
							stop_reason: { type: "requires_action" },
						},
					)
				} else if (event.type === "user.custom_tool_result") {
					timeline.push(
						{
							id: "msg_final",
							seq: (seq += 1),
							type: "agent.message",
							content: [{ type: "text", text: `The sum is ${event.content[0]?.text}` }],
						},
						{
							id: "idle_done",
							seq: (seq += 1),
							type: "session.status_idle",
							stop_reason: { type: "end_turn" },
						},
					)
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) =>
				timeline.filter((e) => (e.seq ?? 0) > afterSeq),
		}

		const addTool = defineTool<{ readonly a: number; readonly b: number }, number>({
			name: "add_numbers",
			description: "Adds two numbers locally",
			inputSchema: {
				type: "object",
				properties: { a: { type: "number" }, b: { type: "number" } },
				required: ["a", "b"],
			},
			parse: (raw) => {
				if (!isLocalToolJsonObject(raw)) {
					throw new Error("Expected object input")
				}
				const a = raw["a"]
				const b = raw["b"]
				if (typeof a !== "number" || typeof b !== "number") {
					throw new Error("Expected numeric a and b")
				}
				return { a, b }
			},
			execute: ({ a, b }: { readonly a: number; readonly b: number }) => a + b,
		})

		const result = await runWithLocalTools(client, {
			sessionId: "sess_local_1",
			prompt: "Compute 19 + 23",
			tools: [addTool],
			pollIntervalMs: 0,
		})

		expect(result.stopReason).toBe("end_turn")
		expect(result.text).toBe("The sum is 42")
		expect(result.toolRuns).toEqual([
			{ callId: "call_add", toolName: "add_numbers", isError: false, output: "42" },
		])
		expect(sentEvents).toHaveLength(2)
		expect(sentEvents[1]).toMatchObject({
			type: "user.custom_tool_result",
			custom_tool_use_id: "call_add",
			is_error: false,
		})
	})

	it("returns structured is_error results when a local tool throws or is unregistered", async () => {
		const sent: Array<LocalToolOutgoingEvent> = []
		const timeline: Array<LocalToolEvent> = []
		let seq = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				sent.push(event)
				if (event.type === "user.message") {
					timeline.push({
						id: "call_boom",
						seq: (seq += 1),
						type: "agent.custom_tool_use",
						name: "failing_tool",
						input: {},
					})
				} else {
					timeline.push({
						id: "idle_done",
						seq: (seq += 1),
						type: "session.status_idle",
						stop_reason: { type: "end_turn" },
					})
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) =>
				timeline.filter((e) => (e.seq ?? 0) > afterSeq),
		}

		const boom = defineTool({
			name: "failing_tool",
			description: "Always throws",
			inputSchema: { type: "object" },
			execute: () => {
				throw new Error("disk full")
			},
		})

		const result = await runWithLocalTools(client, {
			sessionId: "sess_err",
			prompt: "Run failing tool",
			tools: [boom],
			pollIntervalMs: 0,
		})

		expect(result.toolRuns).toEqual([
			{ callId: "call_boom", toolName: "failing_tool", isError: true, output: "disk full" },
		])
		expect(sent[1]).toMatchObject({ is_error: true })
	})
})
