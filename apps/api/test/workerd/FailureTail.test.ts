import { expect, it } from "vitest"
import { FAILURE_TAIL_BYTES, reportWorkerOutput } from "./FailureTail.ts"

it("prints the final 500 lines across chunks with split carriage returns", () => {
	const logs = Array.from({ length: 1000 }, (_, index) => [`line ${index}\r`, "\n"]).flat()
	const messages: Array<string> = []
	reportWorkerOutput(new Set([{ stage: "unit", running: true, logs }]), "failed", (value) =>
		messages.push(value),
	)
	expect(messages).toHaveLength(1)
	const message = messages[0]
	expect(message).toContain("last 500 of 1001 lines")
	expect(message).not.toContain("line 500\n")
	expect(message).toContain("line 501\nline 502\n")
	expect(message).not.toContain("\r")
	expect(message).toContain("line 999\n\n--- end")
})

it("bounds a long final line in bytes and keeps complete UTF-8 characters", () => {
	const logs = ["first line\n", `${"雪😀".repeat(150_000)}✓`]
	const messages: Array<string> = []
	reportWorkerOutput(new Set([{ stage: "unit", running: true, logs }]), "failed", (value) =>
		messages.push(value),
	)
	const message = messages[0] ?? ""
	expect(message).toContain("last 1 of 2 lines")
	expect(message).toContain("[output truncated]")
	expect(message).toContain("雪😀✓\n--- end")
	expect(message).not.toContain("�")
	expect(Buffer.byteLength(message)).toBeLessThanOrEqual(FAILURE_TAIL_BYTES + 160)
	expect(logs[1]?.endsWith("雪😀✓")).toBe(true)
})

it("leaves passing output silent, drops stopped stages and keeps full logs for a later failure", () => {
	const live = { stage: "live", running: true, logs: ["old output\r", "\nnew output"] }
	const outputs = new Set([live, { stage: "stopped", running: false, logs: ["elsewhere"] }])
	const messages: Array<string> = []
	const write = (value: string) => messages.push(value)
	reportWorkerOutput(outputs, undefined, write)
	expect(messages).toEqual([])
	expect([...outputs]).toEqual([live])
	reportWorkerOutput(outputs, "later", write)
	expect(messages[0]).toContain("old output\nnew output")
	expect(live.logs).toEqual(["old output\r", "\nnew output"])
})
