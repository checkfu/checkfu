import { MAX_SESSION_INITIAL_MESSAGES_BYTES } from "@checkfu/sdk/Limits"
import { expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { SessionCreated } from "../src/Session/CreateSession.command.ts"
import {
	InitialMessages,
	decodeInitialMessageImages,
	decodeInitialMessages,
	encodeInitialMessages,
	initialMessagesBytes,
} from "../src/Session/InitialMessages.ts"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_SESSION_INITIAL_EVENTS } from "../src/Session/SessionTypes.ts"

const validBatch = Schema.is(InitialMessages)
const batch = (messages: ReadonlyArray<string>) => ({
	count: messages.length,
	messages: encodeInitialMessages(messages.map((text) => [{ type: "text", text }])),
})

it("validates the text, count and UTF-8 bytes of queued messages", () => {
	const full = Array.from({ length: MAX_SESSION_INITIAL_EVENTS }, () => "message")
	expect(validBatch(batch(["One"]))).toBe(true)
	expect(validBatch(batch(full))).toBe(true)
	for (const messages of ["[]", "[", "{}", "[[1]]", "[[]]", '[[""]]']) {
		expect(validBatch({ count: 1, messages })).toBe(false)
	}
	const tooMany = JSON.stringify([...full, "extra"].map((text) => [text]))
	expect(() => decodeInitialMessages(tooMany)).toThrow()
	expect(validBatch({ count: MAX_SESSION_INITIAL_EVENTS + 1, messages: tooMany })).toBe(false)
	expect(
		validBatch({ count: 1, messages: JSON.stringify([["a".repeat(MAX_MESSAGE_TEXT_LENGTH + 1)]]) }),
	).toBe(false)
	const joined = "a".repeat(MAX_MESSAGE_TEXT_LENGTH - 2)
	expect(validBatch({ count: 1, messages: JSON.stringify([[joined, "b"]]) })).toBe(true)
	expect(validBatch({ count: 1, messages: JSON.stringify([[joined, "bb"]]) })).toBe(false)

	const wide = Array.from({ length: 21 }, () => "界".repeat(MAX_MESSAGE_TEXT_LENGTH))
	const base = initialMessagesBytes(batch([...wide, "a"]).messages)
	const remaining = MAX_SESSION_INITIAL_MESSAGES_BYTES - base
	const last = "界".repeat(Math.floor(remaining / 3)) + "a".repeat((remaining % 3) + 1)
	const maximum = batch([...wide, last])
	expect(initialMessagesBytes(maximum.messages)).toBe(MAX_SESSION_INITIAL_MESSAGES_BYTES)
	expect(validBatch(maximum)).toBe(true)
	const oversized = batch([...wide, `${last}a`])
	expect(initialMessagesBytes(oversized.messages)).toBe(MAX_SESSION_INITIAL_MESSAGES_BYTES + 1)
	expect(validBatch(oversized)).toBe(false)
})

it("decodes Session creation events with and without queued messages", () => {
	const decode = Schema.decodeUnknownSync(SessionCreated)
	const created = {
		_tag: "session.created",
		agent_id: "agent_saved",
		agent_version: 1,
		environment_id: "env_saved",
		title: null,
		resources: [],
		vault_ids: [],
		metadata: "{}",
	}
	const pending = batch(["first", "second"])
	expect(decode(created).initial_messages).toBeUndefined()
	expect(decode({ ...created, initial_messages: pending }).initial_messages).toEqual(pending)
})

it("keeps each queued message's images beside its text", () => {
	const image = { file_id: "file_1", media_type: "image/png" as const }
	const encoded = encodeInitialMessages(
		[[{ type: "text", text: "look" }], [{ type: "text", text: "then this" }]],
		[[image], undefined],
	)
	expect(validBatch({ count: 2, messages: encoded })).toBe(true)
	expect(decodeInitialMessages(encoded)).toEqual([
		[{ type: "text", text: "look" }],
		[{ type: "text", text: "then this" }],
	])
	expect(decodeInitialMessageImages(encoded)).toEqual([[image], undefined])
})
