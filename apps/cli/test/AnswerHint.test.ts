import { shellQuote } from "../src/ShellQuote.ts"
import { spawnSync } from "node:child_process"
import { describe, expect, it } from "@effect/vitest"
import {
	MAX_SHOWN_ARGUMENT_CHARACTERS,
	answerHint,
	describeWaitingCall,
} from "../src/Commands/SessionsConnect.ts"

describe("answering a waiting call from the terminal", () => {
	it("prints a command the shell reads back exactly", () => {
		const hint = answerHint("sess_1", "tu_7", "confirmation")
		expect(hint).toBe(
			`checkfu sessions:events send --session-id sess_1 --event '{"type":"user.tool_confirmation","tool_use_id":"tu_7","result":"allow"}'`,
		)
		const tricky = `it's "quoted" $HOME`
		const echoed = spawnSync("sh", ["-c", `printf %s ${shellQuote(tricky)}`], { encoding: "utf8" })
		expect(echoed.stdout).toBe(tricky)
	})

	it("prints a result for a custom tool, and a hint that names both answers for a call it did not see", () => {
		expect(answerHint("sess_1", "tu_8", "result")).toContain('"type":"user.custom_tool_result"')
		expect(answerHint("sess_1", "tu_9", undefined)).toBe(
			"tu_9 waits: answer it with a user.tool_confirmation, a user.custom_tool_result or, for a question, a user.answer event",
		)
	})

	it("shows the server, the tool and the arguments before the command that allows the call", () => {
		const lines = describeWaitingCall("sess_1", "tu_7", {
			awaits: "confirmation",
			name: "delete_branch",
			server: "github",
			input: { repo: "acme/site", branch: "main\u001b[2J" },
			inputTruncated: false,
		})
		expect(lines[0]).toBe("[waits] github: delete_branch (tu_7)")
		expect(lines[1]).toBe(String.raw`  arguments: {"repo":"acme/site","branch":"main\u001b[2J"}`)
		expect(lines[2]).toBe(`  allow: ${answerHint("sess_1", "tu_7", "confirmation")}`)
		expect(lines).toHaveLength(3)

		const custom = describeWaitingCall("sess_1", "tu_8", {
			awaits: "result",
			name: "lookup_order",
			server: undefined,
			input: { order: 42 },
			inputTruncated: false,
		})
		expect(custom[0]).toBe("[waits] custom tool lookup_order (tu_8)")
		expect(custom[2]).toContain("answer: checkfu sessions:events send")
	})

	it("answers an ask_user question with user.answer and the values it offers", () => {
		const lines = describeWaitingCall("sess_1", "tu_5", {
			awaits: "result",
			name: "ask_user",
			server: undefined,
			input: {
				question: "Which color?",
				options: [
					{ label: "Red", value: "red" },
					{ label: "Blue", value: "blue" },
				],
			},
			inputTruncated: false,
		})
		expect(lines[0]).toBe("[waits] question (tu_5)")
		expect(lines[1]).toBe(`  question: "Which color?"`)
		expect(lines[2]).toBe(`  options: "red" (Red), "blue" (Blue)`)
		expect(lines[3]).toBe(
			`  answer: checkfu sessions:events send --session-id sess_1 --event '{"type":"user.answer","question_id":"tu_5","selection":["red"]}'`,
		)
		expect(answerHint("sess_1", "tu_9", undefined)).toContain("user.answer")
	})

	it("bounds long arguments, and offers no approval for a call it did not see", () => {
		const long = describeWaitingCall("sess_1", "tu_7", {
			awaits: "confirmation",
			name: "write",
			server: "docs",
			input: { text: "😀".repeat(5000) },
			inputTruncated: false,
		})
		const shown = long[1]!.slice("  arguments: ".length)
		expect(Array.from(shown.split("…")[0]!)).toHaveLength(MAX_SHOWN_ARGUMENT_CHARACTERS)
		expect(shown).toMatch(/… \(\d+ more characters\)$/u)

		const partial = describeWaitingCall("sess_1", "tu_7", {
			awaits: "confirmation",
			name: "write",
			server: "docs",
			input: { text: "start" },
			inputTruncated: true,
		})
		expect(partial.join("\n")).toContain("cannot be allowed here")
		expect(partial.join("\n")).not.toContain("sessions:events send")

		const unseen = describeWaitingCall("sess_1", "tu_9", undefined)
		expect(unseen[0]).toBe("[waits] tu_9: read its use event before answering")
		expect(unseen[1]).toBe("  show: checkfu sessions:events list --session-id sess_1")
		expect(unseen.join("\n")).not.toContain('"result":"allow"')
	})
})
