import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { test } from "node:test"
import { NativeStepResult, encodeNativeStepResult } from "../src/Protocol.ts"

const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(NativeStepResult))
const limit = MAX_MESSAGE_TEXT_LENGTH
const exact = "x".repeat(limit)
const split = "x".repeat(limit - 1) + "📝"
const overflowPair = exact + "📝"
const escaped = "\u0000".repeat(limit + 1)
const multibyte = "便".repeat(limit + 1)
const reply = (text: string) => ({ type: "reply" as const, text })
const envelopeBytes = Buffer.byteLength(JSON.stringify(reply("")))

for (const [name, text, prefix] of [
	["empty reply", "", ""],
	["exact limit", exact, exact],
	["one over", exact + "y", exact + "y"],
	["large ASCII reply", "x".repeat(131_072), exact + "x"],
	["surrogate pair crossing the visible limit", split + "tail", split],
	["surrogate pair starting after the visible limit", overflowPair + "tail", overflowPair],
	["escaped text", escaped + escaped, escaped],
	["multibyte text", multibyte + multibyte, multibyte],
] as const) {
	await test(name, () => {
		const encoded = encodeNativeStepResult(reply(text))
		assert.equal(encoded._tag, "Success")
		const bytes = Buffer.byteLength(encoded.value)
		assert.equal(bytes, Buffer.byteLength(JSON.stringify(reply(prefix))))
		assert.ok(bytes <= envelopeBytes + 6 * (limit + 2))
		const decoded = decodeResult(encoded.value)
		assert.equal(decoded.type, "reply")
		assert.ok(decoded.text === prefix)
		assert.ok(decoded.text.isWellFormed())
	})
}

await test("leaves tool-call results intact", () => {
	const call = {
		type: "tool_call",
		id: "call_1",
		name: "read_note",
		arguments: { path: "note.txt" },
	} as const
	const encoded = encodeNativeStepResult(call)
	assert.equal(encoded._tag, "Success")
	assert.deepEqual(decodeResult(encoded.value), call)
})
