import { describe, expect, it } from "vitest"
import {
	PROCESS_TOOL_DECLARATIONS,
	PROCESS_TOOL_NAMES,
	runProcessTool,
} from "../src/Workspace/ProcessTools.ts"
import type { MachineScript } from "../src/Workspace/ProcessTools.ts"

const textOf = (result: { readonly content: ReadonlyArray<{ readonly type: string }> }) =>
	result.content.map((part) => ("text" in part ? String(part.text) : "")).join("")

const options = {
	workingDirectory: "/workspace",
	newId: () => "p0123456789ab",
	sleep: async () => {},
}

describe("background process tools", () => {
	it("declares each tool with an object of parameters", () => {
		expect(PROCESS_TOOL_DECLARATIONS.map(({ name }) => name)).toEqual([...PROCESS_TOOL_NAMES])
		for (const tool of PROCESS_TOOL_DECLARATIONS) {
			expect(tool.parameters.type).toBe("object")
		}
	})

	it("watches the output until a line matches, reading on from where it left off", async () => {
		const log = ["booting\n", "still booting\n", "listening on 8080\n"]
		const offsets: Array<string> = []
		let polls = 0
		const run: MachineScript = async (_script, args) => {
			offsets.push(args[1] ?? "")
			const shown = log.slice(0, Math.min(log.length, polls + 1)).join("")
			polls += 1
			return {
				ok: true,
				output: `running ${shown.length}\n${shown.slice(Number(args[1]))}`,
			}
		}
		const result = await runProcessTool(
			"process_watch",
			{ process_id: "p0123456789ab", pattern: "listen" },
			run,
			options,
			new AbortController().signal,
		)
		expect(textOf(result)).toContain("printed a matching line: listening on 8080")
		expect(offsets).toEqual(["0", "8", "22"])
	})

	it("says the process ended when it exits before a line matches", async () => {
		const run: MachineScript = async () => ({ ok: true, output: "exited 1 5\nboom\n" })
		const result = await runProcessTool(
			"process_watch",
			{ process_id: "p0123456789ab", pattern: "listen" },
			run,
			options,
			new AbortController().signal,
		)
		expect(textOf(result)).toContain("p0123456789ab exited 1 before printing a matching line")
	})

	it("refuses an ID it did not issue and arguments that do not fit", async () => {
		const run: MachineScript = async () => ({ ok: true, output: "missing\n" })
		const signal = new AbortController().signal
		expect(
			textOf(
				await runProcessTool("process_read", { process_id: "p0123456789ab" }, run, options, signal),
			),
		).toContain("No background process p0123456789ab")
		const bad = await runProcessTool("process_stop", { process_id: "../etc" }, run, options, signal)
		expect(bad.isError).toBe(true)
	})
})
