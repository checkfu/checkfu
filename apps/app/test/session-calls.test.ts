import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { describe, expect, it, vi } from "vitest"
import { renderTranscript } from "./render-transcript.ts"
import type * as SessionFold from "@checkfu/sdk/SessionFold"

const folds = vi.hoisted(() => ({ count: 0 }))

vi.mock("@checkfu/sdk/SessionFold", async (original) => {
	const actual = await original<typeof SessionFold>()
	return {
		...actual,
		foldSessionEvents: (...args: Parameters<typeof actual.foldSessionEvents>) => {
			folds.count += 1
			return actual.foldSessionEvents(...args)
		},
	}
})

const { sessionCallsOf } = await import("../src/tool-calls.ts")

const at = "2026-11-24T00:00:00.000Z"
const events: ReadonlyArray<JsonSessionEvent> = [
	{
		id: "evt_1",
		seq: 1,
		created_at: at,
		processed_at: at,
		type: "agent.mcp_tool_use",
		tool_use_id: "tu_1",
		mcp_server_name: "github",
		name: "deploy",
		input: {},
		evaluated_permission: "ask",
	},
	{
		id: "evt_2",
		seq: 2,
		created_at: at,
		processed_at: at,
		type: "session.status_idle",
		turn: 1,
		stop_reason: { type: "requires_action", event_ids: ["tu_1", "tu_0"] },
	},
] as ReadonlyArray<JsonSessionEvent>

describe("the session's tool calls", () => {
	it("preserves system and user text block boundaries and joins agent reply chunks", async () => {
		const message = (
			type: "system.message" | "user.message" | "agent.message",
			seq: number,
			...texts: ReadonlyArray<string>
		): JsonSessionEvent => ({
			id: `evt_${seq}`,
			seq,
			created_at: at,
			processed_at: at,
			type,
			content: texts.map((text) => ({ type: "text", text })),
		})
		const html = await renderTranscript([
			message(
				"system.message",
				1,
				"Stay brief.",
				"Be precise.",
				"Use metric units.\nRound totals.",
			),
			message("system.message", 2, "Keep the heading."),
			message("system.message", 3),
			message("user.message", 4, "first", "last"),
			message("agent.message", 5, "first", "last"),
		])
		const paragraphs = Array.from(html.matchAll(/<p\b[^>]*>([^<]*)<\/p>/gu), ([, text]) => text)
		expect(paragraphs).toEqual([
			"Stay brief.\nBe precise.\nUse metric units.\nRound totals.",
			"Keep the heading.",
			"",
			"You",
			"Agent",
		])
		expect(html).toContain("first\nlast")
		expect(html).toContain("firstlast")
	})
	it("folds the history once for the transcript, waiting calls and calls still to find", async () => {
		folds.count = 0
		const calls = sessionCallsOf(events)
		const html = await renderTranscript(events, { calls: calls.fold, answers: true })
		expect(folds.count).toBe(1)
		expect([...calls.waiting]).toEqual(["tu_1", "tu_0"])
		expect(calls.unseen).toEqual(["tu_0"])
		expect(html).toContain("deploy")
	})
})
