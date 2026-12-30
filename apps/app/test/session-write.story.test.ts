import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { Effect } from "effect"
import { HtmlCommand } from "effect/ui/html"
import { Story } from "effect/ui/testing"
import { expect, it } from "vitest"
import { SessionWrite, WriteOutcome, WriteSession } from "../src/effect-ui/SessionActions.ts"
import { SessionDetail } from "../src/pages/SessionDetail.ts"
import { transcriptSession as session } from "./transcript-fixture.ts"

const sessionId = session.id
const open = (data: ReadonlyArray<JsonSessionEvent> = []) =>
	Story.make(SessionDetail, { sessionId }).pipe(
		Effect.map((s) =>
			s
				.given((model) => model, {
					session,
					role: { role: "member" },
					environment: "Workspace",
					history: [{ cursor: null, page: { data, next_page: null } }],
				})
				.keepPending("output"),
		),
	)
const write = (action: SessionWrite) => WriteSession.make({ sessionId, action })
const refused = WriteOutcome.Refused({ error: "Try again", signedOut: false, settled: false })

it("replays the same send and retries the original intent", () => {
	const replay = () =>
		Effect.gen(function* () {
			const s = yield* open()
			const send = { _tag: "Send", candidate: "first" } as const
			const action = SessionWrite.Send({ text: "hello", images: [], key: "first" })
			const fresh = SessionWrite.Send({ text: "changed", images: [], key: "fresh" })
			s.send({ _tag: "SetDraft", text: "hello" }).send(send)
			const initial = s.model
			s.expectExact(write(action), HtmlCommand.Focus)
				.resolve(HtmlCommand.Focus, { found: true })
				.keepPending(WriteSession)
				.send({ _tag: "Send", candidate: "ignored" })
				.expectExact(write(action))
				.resolve(WriteSession, { action, outcome: refused })
				.send({ _tag: "Send", candidate: "retry" })
				.expectExact(write(action), HtmlCommand.Focus)
				.resolve(HtmlCommand.Focus, { found: true })
				.resolve(WriteSession, { action, outcome: refused })
				.send({ _tag: "SetDraft", text: "changed" })
				.send({ _tag: "Send", candidate: "fresh" })
				.expectExact(write(fresh), HtmlCommand.Focus)
				.resolve(HtmlCommand.Focus, { found: true })
				.resolve(WriteSession, { action: fresh, outcome: refused })
			return initial
		}).pipe(Effect.scoped, Effect.runSync)
	expect(replay()).toEqual(replay())
})

it("retries an interrupt with the original key until the turn changes", () => {
	Effect.gen(function* () {
		const s = yield* open()
		const action = SessionWrite.Interrupt({ key: "first" })
		const second = SessionWrite.Interrupt({ key: "second" })
		s.loaded("session", { ...session, status: "running" })
			.send({ _tag: "Interrupt", candidate: "first" })
			.expectExact(write(action))
			.resolve(WriteSession, { action, outcome: refused })
			.send({ _tag: "Interrupt", candidate: "retry" })
			.expectExact(write(action))
			.resolve(WriteSession, { action, outcome: refused })
			.loaded("session", { ...session, status: "running", turn: 2 })
			.send({ _tag: "Interrupt", candidate: "second" })
			.expectExact(write(second))
			.resolve(WriteSession, { action: second, outcome: refused })
	}).pipe(Effect.scoped, Effect.runSync)
})

const envelope = (seq: number) => ({
	id: `evt_${seq}`,
	seq,
	created_at: session.created_at,
	processed_at: session.created_at,
})
const call = (seq: number, id: string): JsonSessionEvent => ({
	...envelope(seq),
	type: "agent.custom_tool_use",
	tool_use_id: id,
	name: "fixture",
	input: {},
})
const calls: ReadonlyArray<JsonSessionEvent> = [
	{
		...envelope(3),
		type: "session.status_idle",
		usage: { input_tokens: 0, output_tokens: 0 },
		stop_details: null,
		turn: 1,
		stop_reason: { type: "requires_action", event_ids: ["tu_a", "tu_b"] },
	},
	call(2, "tu_b"),
	call(1, "tu_a"),
]
const answer = (id: string, key: string, value = "ok") =>
	SessionWrite.Answer({ id, kind: "result", value, failed: false, selection: [], key })
const settled = WriteOutcome.Refused({ error: "Already answered", signedOut: false, settled: true })

it.each(["tu_a", "tu_b"])("keeps concurrent answers independent when %s settles first", (first) => {
	Effect.gen(function* () {
		const s = yield* open(calls)
		const a = answer("tu_a", "one")
		const b = answer("tu_b", "two")
		s.send({ _tag: "Answer", id: "tu_a", kind: "result", candidate: "one", reply: "ok" })
			.keepPending(write(a))
			.send({ _tag: "Answer", id: "tu_b", kind: "result", candidate: "two", reply: "ok" })
			.expectExact(write(a), write(b))
		const lock = { action: a, outcome: settled }
		const retry = { action: b, outcome: refused }
		for (const receipt of first === "tu_a" ? [lock, retry] : [retry, lock]) {
			s.resolve(write(receipt.action), receipt)
		}
		expect(s.model.answers.tu_a?.state).toBe("locked")
		expect(s.model.answers.tu_b?.state).toBe("editing")
		const changed = answer("tu_b", "changed", "new")
		s.send({ _tag: "Answer", id: "tu_b", kind: "result", candidate: "changed", reply: "new" })
			.expectExact(write(changed))
			.keepPending(WriteSession)
			.send({ _tag: "Written", receipt: { action: b, outcome: settled } })
		expect(s.model.answers.tu_b?.state).toBe("pending")
		s.resolve(WriteSession, { action: changed, outcome: refused })
	}).pipe(Effect.scoped, Effect.runSync)
})
