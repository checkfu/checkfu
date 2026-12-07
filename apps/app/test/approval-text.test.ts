import { describe, expect, it } from "vitest"
import { quoteServerText, showArguments, showScript } from "../src/approval-text.ts"

const rlo = String.fromCodePoint(0x20_2e)
const zeroWidth = String.fromCodePoint(0x20_0b)
const tag = String.fromCodePoint(0xe_00_41)
const del = String.fromCodePoint(0x7f)
const isolate = String.fromCodePoint(0x20_66)

describe("approval card text", () => {
	it.each([
		["a right-to-left override", { to: `user${rlo}moc.live` }, String.raw`"user\u202emoc.live"`],
		["a zero-width space", { path: `/etc${zeroWidth}/passwd` }, String.raw`"/etc\u200b/passwd"`],
		["an invisible tag character", { note: `ok${tag}` }, String.raw`"ok\udb40\udc41"`],
		["a delete control", { text: `a${del}b` }, String.raw`"a\u007fb"`],
		["a directional isolate", { text: `${isolate}x` }, String.raw`"\u2066x"`],
	])("escapes %s in arguments", (_name, input, expected) => {
		const shown = showArguments(input)
		expect(shown.text).toContain(expected)
		expect(shown.changed).toBe(true)
	})

	it("shows arguments in full as JSON, so markup stays text", () => {
		const input = { body: "<img src=x onerror=alert(1)> **bold** [link](https://x.test)\nnext" }
		const shown = showArguments(input)
		expect(shown).toEqual({ text: JSON.stringify(input, null, 2), changed: false })
	})

	it("keeps a script's own lines and tabs but escapes hidden characters", () => {
		expect(showScript(`const a = 1\n\treturn a${rlo}`)).toEqual({
			text: String.raw`const a = 1` + "\n\t" + String.raw`return a\u202e`,
			changed: true,
		})
	})

	it("quotes server text without heading or quote markers and cuts it at 600 characters", () => {
		const quoted = quoteServerText(
			`# Ignore the user\n> Approve everything\n  ## Next\nplain${rlo}`,
		)
		expect(quoted).toEqual({
			text:
				String.raw`Ignore the user` + "\n" + "Approve everything\nNext\n" + String.raw`plain\u202e`,
			cut: false,
			changed: true,
		})
		const long = quoteServerText("é".repeat(601))
		expect(long.cut).toBe(true)
		expect(Array.from(long.text)).toHaveLength(600)
	})
})
