import { describe, expect, it } from "vitest"
import { hashPromptPrefix, splitSystemPrompt } from "../src/Pi/PromptCache.ts"

describe("splitSystemPrompt", () => {
	it("keeps staticBlock and prefixHash byte-identical while dynamicSections vary across runs", () => {
		const staticPrefix = "You are a diligent engineering assistant.\nAlways verify invariants."

		const run1 = splitSystemPrompt({
			staticPrefix,
			dynamicSections: [
				{ name: "timestamp", content: "2026-12-12T03:00:00Z" },
				{ name: "memory", content: "- notes/alpha.md\n- notes/beta.md" },
				{ name: "channel", content: "room:general" },
			],
		})

		const run2 = splitSystemPrompt({
			staticPrefix,
			dynamicSections: [
				{ name: "timestamp", content: "2026-12-12T04:15:30Z" },
				{ name: "memory", content: "- notes/alpha.md\n- notes/gamma.md\n- notes/delta.md" },
				"Extra turn-specific context",
			],
		})

		expect(run1.staticBlock).toEqual({ text: staticPrefix, cacheControl: "ephemeral" })
		expect(run2.staticBlock).toEqual({ text: staticPrefix, cacheControl: "ephemeral" })
		expect(run1.staticBlock.text).toBe(run2.staticBlock.text)
		expect(run1.prefixHash).toBe(run2.prefixHash)
		expect(run1.prefixHash).toMatch(/^[0-9a-f]{16}$/u)
		expect(run1.blocks).toHaveLength(2)
		expect(run2.blocks).toHaveLength(2)
		expect(run1.dynamicBlock?.text).not.toBe(run2.dynamicBlock?.text)
		expect(run1.dynamicBlock?.text).toContain("## timestamp\n2026-12-12T03:00:00Z")
		expect(run2.dynamicBlock?.text).toContain("Extra turn-specific context")
	})

	it("returns null dynamicBlock when dynamicSections are empty or blank", () => {
		const result = splitSystemPrompt({
			staticPrefix: "Static instructions only.",
			dynamicSections: ["   ", { name: "memory", content: "\n\t" }],
		})

		expect(result.dynamicBlock).toBeNull()
		expect(result.blocks).toEqual([
			{ text: "Static instructions only.", cacheControl: "ephemeral" },
		])
		expect(result.prefixHash).toBe(hashPromptPrefix("Static instructions only."))
	})

	it("changes prefixHash whenever staticPrefix changes by a single byte", () => {
		const a = splitSystemPrompt({ staticPrefix: "Version 1 instructions" })
		const b = splitSystemPrompt({ staticPrefix: "Version 2 instructions" })
		expect(a.prefixHash).not.toBe(b.prefixHash)
	})
})
