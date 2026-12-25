import { describe, expect, it } from "vitest"
import { approvalSummary } from "../src/Session/ApprovalSummary.ts"

const builtin = (name: string, input: unknown) =>
	approvalSummary({ name, server: "builtin", input })

describe("approvalSummary", () => {
	it("says what a built-in tool that asks will do", () => {
		expect(builtin("bash", { command: "rm -rf build\nnpm ci" })).toBe("Run: rm -rf build npm ci")
		expect(builtin("write", { path: "/workspace/a.md", content: "héllo" })).toBe(
			"Write /workspace/a.md (6 bytes)",
		)
		expect(
			builtin("edit", { path: "/workspace/a.ts", edits: [{ oldText: "a", newText: "b" }] }),
		).toBe("Edit /workspace/a.ts (1 change)")
		expect(builtin("delete", { path: "/workspace/old" })).toBe("Delete /workspace/old")
		expect(builtin("send_channel_message", { text: "Build done\nAll green" })).toBe(
			"Send to this conversation: Build done",
		)
		expect(
			builtin("send_channel_message", {
				text: "Here",
				files: ["/workspace/a.pdf", "/workspace/b"],
			}),
		).toBe("Send /workspace/a.pdf, /workspace/b to this conversation: Here")
		expect(
			builtin("send_channel_message", {
				text: "Report",
				conversation_id: "chc_1",
				take_replies: true,
			}),
		).toBe("Send to chc_1 and take its replies: Report")
	})

	it("shows the input when a field the summary needs is missing, or the tool has none of its own", () => {
		expect(builtin("bash", { cmd: "ls" })).toBe('{"cmd":"ls"}')
		expect(approvalSummary({ name: "publish", server: "reports", input: { title: "Q3" } })).toBe(
			'{"title":"Q3"}',
		)
		expect(approvalSummary({ name: "bash", server: "reports", input: { command: "ls" } })).toBe(
			'{"command":"ls"}',
		)
		expect(approvalSummary({ name: "publish", server: "reports", input: {} })).toBeNull()
	})

	it("keeps to one line of at most 200 characters", () => {
		const summary = builtin("bash", { command: "echo ".repeat(100) })
		expect(summary?.length).toBe(200)
		expect(summary?.endsWith("…")).toBe(true)
	})
})
