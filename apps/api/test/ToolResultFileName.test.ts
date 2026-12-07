import { expect, it } from "vitest"
import { isToolResultFileName } from "../src/Workspace/ToolResultFileName.ts"

it("accepts every file a harness writes for an oversized tool result, and nothing else", () => {
	for (const name of ["1.png", "12.webp", "structured.json", "content.txt", "content.json"]) {
		expect(isToolResultFileName(name), name).toBe(true)
	}
	for (const name of ["0.png", "../content.txt", "content.txt/x", "content.md", "1.svg", ""]) {
		expect(isToolResultFileName(name), name).toBe(false)
	}
})
