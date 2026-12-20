import type { Context } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { turnMachineMs } from "../src/Pi/PiModelUsage.ts"
import { withMachineTime } from "../src/Workspace/PiWorkspace.ts"

const user = (text: string): Context["messages"][number] => ({
	role: "user",
	content: text,
	timestamp: 0,
})
const toolResult = (
	id: string,
	machine?: { readonly duration_ms: number; readonly setup_ms?: number },
): Context["messages"][number] => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	content: [{ type: "text", text: "ok" }],
	isError: false,
	timestamp: 0,
	...(machine === undefined
		? {}
		: {
				details: withMachineTime(undefined, {
					started_at: "2026-01-01T00:00:00.000Z",
					...machine,
				}),
			}),
})

describe("turnMachineMs", () => {
	it("adds the machine time, setup included, of the tool results since the last user message", () => {
		expect(
			turnMachineMs({
				messages: [
					user("first"),
					toolResult("t1", { duration_ms: 5000 }),
					user("second"),
					toolResult("t2", { duration_ms: 1004, setup_ms: 300 }),
					toolResult("t3"),
					toolResult("t4", { duration_ms: 6 }),
				],
			}),
		).toEqual({ turn_machine_ms: 1310 })
	})

	it("sends nothing for a turn whose tools used no machine", () => {
		expect(turnMachineMs({ messages: [user("hi"), toolResult("t1")] })).toEqual({})
	})
})
