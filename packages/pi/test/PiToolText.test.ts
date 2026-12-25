import { describe, expect, it } from "vitest"
import { boundModelOutput } from "../src/Pi/PiToolText.ts"
import { MODEL_TEXT_LIMITS } from "../src/Protocol/Limits.ts"

const WHAT = "The result of list_rows"
const SAVED = "/workspace/.checkfu/tool-results/1/2/content.txt"
const MOST = MODEL_TEXT_LIMITS.maxBytes
const bytes = (text: string) => new TextEncoder().encode(text).byteLength

const shown = (text: string): string => {
	const output = boundModelOutput([{ type: "text", text }], WHAT, { saved: SAVED })
	const first = output[0]
	return first?.type === "text" ? first.text : ""
}

const headOf = (text: string): string => text.slice(0, text.lastIndexOf("\n[truncated: "))

describe("boundModelOutput", () => {
	it("shows the start of a long line that follows short ones", () => {
		const rows = Array.from({ length: 4000 }, (_, id) => ({ id, name: `row ${id}` }))
		const text = `HTTP 200\ncontent-type: application/json\n\n${JSON.stringify({ rows })}`
		expect(bytes(text)).toBeGreaterThan(MOST)

		const result = shown(text)
		const head = headOf(result)
		const start = 'HTTP 200\ncontent-type: application/json\n\n{"rows":[{"id":0,'
		expect(head.slice(0, start.length)).toBe(start)
		expect(text.startsWith(head)).toBe(true)
		expect(bytes(head)).toBeGreaterThan(MOST - 1024)
		expect(bytes(result)).toBeLessThanOrEqual(MOST)
		const more = bytes(text) - bytes(head)
		expect(result.slice(head.length)).toBe(
			`\n[truncated: ${more} bytes more; the whole result is saved at ${SAVED}]`,
		)
	})

	it("shows the start of a first line longer than the text may be, and says how much it leaves out", () => {
		const text = "word ".repeat(30_000)
		const result = shown(text)
		const head = headOf(result)
		expect(text.startsWith(head)).toBe(true)
		expect(bytes(head)).toBeGreaterThan(MOST - 1024)
		expect(bytes(result)).toBeLessThanOrEqual(MOST)
		const more = bytes(text) - bytes(head)
		expect(result.slice(head.length)).toBe(
			`\n[truncated: ${more} bytes more; the whole result is saved at ${SAVED}]`,
		)
	})

	it("cuts a long line between characters, not inside one", () => {
		const text = `ok\n${"😀".repeat(20_000)}`
		const head = headOf(shown(text))
		expect(text.startsWith(head)).toBe(true)
		expect(bytes(head)).toBeGreaterThan(MOST - 1024)
		expect(() => encodeURIComponent(head)).not.toThrow()
	})

	it("ends on a whole line when lines that fit fill the text", () => {
		const line = "x".repeat(99)
		const head = headOf(shown(`${line}\n`.repeat(1000)))
		expect(bytes(head)).toBeGreaterThan(MOST - 1024)
		expect(head.split("\n").every((kept) => kept === line)).toBe(true)
	})
})
