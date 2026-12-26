import { SessionId } from "@checkfu/domain/Session"
import * as Callback from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { storageCallbacks } from "alchemy/Workers/StorageCallbacks"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as TestClock from "effect/testing/TestClock"
import { expect, it } from "vitest"
import { makeChannelReplies } from "../src/Incoming/ChannelReplies.ts"
import type { Admitted, ReplyChat, ReplyFailure } from "../src/Incoming/ChannelReplies.ts"
import type { ChannelSendOutcome } from "../src/Incoming/InboundChannelVault.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"

const session = SessionId.make("sess_replies")
const MINUTE = 60_000
// Stated here, since the API's test harness loads the whole API.
const runtime = {
	Type: "Test",
	id: "test",
	env: {},
	get: () => Effect.undefined,
	set: (id: string) => Effect.succeed(id),
}

type Turn = Effect.Success<ReturnType<Parameters<typeof makeChannelReplies>[0]["turnReply"]>>
type Open = Exclude<Effect.Success<ReturnType<ReplyChat["open"]>>, string>

const taken = (turn: number, thread = "thread", receivedAt = 0): Admitted => ({
	wait: { session, thread, turn, receivedAt, state: "pending" },
	id: `message-${turn}`,
	sent: { seq: turn, receivedAt },
})

/** Replies over memory storage: `turns` says what each turn answered, `send` what the chat platform does. */
const makeQueue = Effect.gen(function* () {
	const storage = makeMemoryObjectStorage()
	const alarm = yield* Ref.make<number | null>(null)
	const { callbacks, fire } = storageCallbacks(storage, {
		set: (at) => Ref.set(alarm, at),
		get: Ref.get(alarm),
	})
	const world = {
		turns: new Map<number, Turn>(),
		/** The turn a message went to from its own, null once it was taken back. */
		moved: new Map<number, number | null>(),
		send: (_text: string): Effect.Effect<ChannelSendOutcome> =>
			Effect.succeed({ status: "sent" } as const),
		access: "active" as "active" | "closed" | "ended" | "unavailable",
		mayWait: true,
		gone: false,
		approvals: [] as ReadonlyArray<string>,
		tried: [] as Array<{ readonly text: string; readonly at: number }>,
		shown: [] as Array<string>,
		ask: (): Effect.Effect<ChannelSendOutcome> => Effect.succeed({ status: "sent" } as const),
		asked: [] as Array<string>,
		reported: [] as Array<ReplyFailure>,
		replied: 0,
		/** How many log lines the channel stops at before it writes them. */
		stops: 0,
	}
	const open: Open = {
		approvals: () =>
			Effect.succeed({
				waiting: new Set(world.approvals),
				buttons: true,
				prompt: (call) => Effect.succeed(`token of ${call}`),
				forget: () => Effect.void,
				send: ({ calls }) =>
					Effect.tap(world.ask(), ({ status }) =>
						Effect.sync(() => void (status === "sent" && world.asked.push(...calls))),
					),
			}),
		typing: () => Effect.void,
		mayWait: () => world.mayWait,
		split: (text) => Effect.succeed(text.split("|")),
		send: (_job, _part, text) =>
			Effect.gen(function* () {
				world.tried.push({ text, at: yield* Clock.currentTimeMillis })
				const outcome = yield* world.send(text)
				if (outcome.status === "sent") {
					world.shown.push(text)
				}
				return outcome
			}),
	}
	const logged = (ended: Effect.Effect<unknown>, line: () => void) =>
		storage.transaction(
			Effect.andThen(
				ended,
				Effect.sync(() => {
					if (world.stops-- > 0) {
						throw new Error("The object stopped.")
					}
					line()
				}),
			),
		)
	const chat: ReplyChat = {
		report: (_job, _at, reason, ended) => logged(ended, () => void world.reported.push(reason)),
		replied: (_job, ended) => logged(ended, () => void (world.replied += 1)),
		open: () => Effect.sync(() => (world.access === "active" ? open : world.access)),
	}
	const reply: Callback.Callback<string> = yield* Callback.makeCallback("reply", (key: string) =>
		Effect.orDie(replies.run(key)),
	).pipe(Effect.provide(callbacks))
	const forget = yield* Callback.makeCallback("forget", (key: string) => storage.delete(key)).pipe(
		Effect.provide(callbacks),
	)
	const replies = makeChannelReplies({
		storage,
		reply,
		forget,
		turnReply: ({ turn }) => Effect.sync(() => world.turns.get(turn)),
		messageTurns: (_session, seqs) =>
			Effect.sync(
				() =>
					new Map(
						seqs.flatMap((seq) => {
							const turn = world.moved.has(seq) ? world.moved.get(seq) : seq
							return turn === null || turn === undefined ? [] : [[seq, turn] as const]
						}),
					),
			),
		chat: Effect.sync(() => (world.gone ? undefined : chat)),
	})
	/** Lets the clock run and runs what comes due. */
	const pass = (ms: number) =>
		Effect.gen(function* () {
			const end = (yield* Clock.currentTimeMillis) + ms
			for (;;) {
				const now = yield* Clock.currentTimeMillis
				const next = (yield* Ref.get(alarm)) ?? end
				if (next >= end) {
					yield* TestClock.adjust(end - now)
					return
				}
				yield* TestClock.adjust(Math.max(0, next - now))
				yield* Ref.set(alarm, null)
				yield* fire
			}
		})
	const owe = (...args: Parameters<typeof taken>) => replies.owe(taken(...args))
	return { ...replies, world, storage, pass, owe, take: replies.owe }
})

const check =
	(
		body: (
			queue: Effect.Success<typeof makeQueue>,
		) => Effect.Effect<void, Callback.CallbackError, RuntimeContext>,
	) =>
	() =>
		Effect.runPromise(
			Effect.flatMap(makeQueue, body).pipe(
				Effect.provideService(RuntimeContext, runtime),
				Effect.provide(TestClock.layer()),
			),
		)

const says = (text: string): Turn => ({ type: "reply", text, failed: false })

it.each([
	["throttled", undefined, [1, 3, 7, 15, 31, 63, 127, 255, 511, 811, 1111]],
	["throttled", 1000, [1, 2, 3, 4, 5, 6, 70, 198, 454, 754, 1054]],
	["unavailable", 400_000, [1, 401, 801, 1201, 1601, 2001, 2401, 2801, 3201, 3601, 4001]],
] as const)("gives up a reply the platform answers with %s after 11 sends", (status, asked, at) =>
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			world.turns.set(1, says("Answer"))
			world.send = () =>
				Effect.succeed({ status, ...(asked === undefined ? {} : { retryAfterMs: asked }) })
			yield* owe(1)
			yield* pass(120 * MINUTE)
			expect(world.tried.map((send) => send.at / 1000)).toEqual(at)
			expect(world.reported).toEqual([`reply_${status}`])
		}),
	)(),
)

it(
	"sends the rest of a long reply after a part was put off, and no part twice",
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			world.turns.set(1, says("one|two|three"))
			let puts = 0
			world.send = (text) =>
				Effect.sync(() =>
					text === "two" && puts++ < 2 ? { status: "throttled" } : { status: "sent" },
				)
			yield* owe(1)
			yield* pass(MINUTE)
			expect(world.shown).toEqual(["one", "two", "three"])
			expect(world.reported).toEqual([])
		}),
	),
)

it(
	"never repeats a send that stopped before its answer, and says it is unconfirmed",
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			world.turns.set(1, says("Answer"))
			world.send = () => Effect.die(new Error("The object stopped."))
			yield* owe(1)
			yield* pass(MINUTE)
			expect(world.tried).toHaveLength(1)
			expect(world.reported).toEqual(["reply_unconfirmed"])
		}),
	),
)

it(
	"keeps a conversation in order while an earlier reply is put off, and holds up no other thread",
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			let down = true
			world.send = (text) =>
				Effect.sync(() => (down && text === "One" ? { status: "throttled" } : { status: "sent" }))
			for (const [turn, text] of ["One", "Two", "Three", "Other"].entries()) {
				world.turns.set(turn + 1, says(text))
			}
			yield* owe(1)
			yield* owe(2)
			yield* owe(3)
			yield* owe(4, "another thread")
			yield* pass(4 * MINUTE)
			expect(world.shown).toEqual(["Other"])
			down = false
			yield* pass(20 * MINUTE)
			expect(world.shown).toEqual(["Other", "One", "Two", "Three"])
		}),
	),
)

it(
	"sends one notice for each message, after the replies its session owes, and logs no answer for it",
	check(({ world, owe, notify, pass }) =>
		Effect.gen(function* () {
			let down = true
			world.send = (text) =>
				Effect.sync(() => (down && text === "One" ? { status: "throttled" } : { status: "sent" }))
			world.turns.set(1, says("One"))
			yield* owe(1)
			for (const message of ["a", "a", "b"]) {
				yield* notify(
					{ message, text: `Notice ${message}` },
					{ session, thread: "thread", receivedAt: 0 },
				)
			}
			yield* pass(4 * MINUTE)
			expect(world.shown).toEqual([])
			down = false
			yield* pass(20 * MINUTE)
			expect(world.shown[0]).toBe("One")
			expect(world.shown.toSorted()).toEqual(["Notice a", "Notice b", "One"])
			yield* notify(
				{ message: "a", text: "Notice a" },
				{ session, thread: "thread", receivedAt: 0 },
			)
			yield* pass(4 * MINUTE)
			expect(world.shown).toHaveLength(3)
			expect(world.replied).toBe(1)
			expect(world.reported).toEqual([])
		}),
	),
)

it(
	"sends a later reply first when it could not be sent after waiting",
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			world.mayWait = false
			world.send = (text) =>
				Effect.succeed({ status: text === "One" ? "throttled" : "sent" } as const)
			world.turns.set(1, says("One"))
			world.turns.set(2, says("Two"))
			yield* owe(1)
			yield* owe(2)
			yield* pass(MINUTE)
			expect(world.shown).toEqual(["Two"])
		}),
	),
)

it(
	"drops a reply to a turn that takes a day, and says so once",
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			yield* owe(1)
			yield* pass(25 * 60 * MINUTE)
			world.turns.set(1, says("Late"))
			yield* pass(60 * MINUTE)
			expect(world.shown).toEqual([])
			expect(world.reported).toEqual(["message_expired"])
		}),
	),
)

it.each([
	["ended", ["credential_unavailable"], []],
	["closed", [], []],
	["unavailable", [], ["Answer"]],
] as const)("handles a channel that is %s for ten minutes", (access, reported, shown) =>
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			world.turns.set(1, says("Answer"))
			world.access = access
			yield* owe(1)
			yield* pass(10 * MINUTE)
			world.access = "active"
			yield* pass(10 * MINUTE)
			expect(world.reported).toEqual(reported)
			expect(world.shown).toEqual(shown)
		}),
	)(),
)

it(
	"answers a message in the turn it was moved to",
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			world.turns.set(1, { type: "silent" })
			world.turns.set(2, says("Moved"))
			world.moved.set(1, 2)
			yield* owe(1)
			yield* pass(MINUTE)
			expect(world.shown).toEqual(["Moved"])
			expect(world.reported).toEqual([])
		}),
	),
)

it(
	"answers a steered message from the turn it went to, and again from the one that turn left it to",
	check(({ world, storage, owe, pass }) =>
		Effect.gen(function* () {
			yield* owe(2)
			world.turns.set(2, { type: "silent" })
			world.moved.set(2, 1)
			yield* pass(MINUTE)
			world.turns.set(1, { type: "silent" })
			world.moved.set(2, 3)
			yield* pass(MINUTE)
			world.turns.set(3, says("Answer"))
			yield* pass(MINUTE)
			expect(world.shown).toEqual(["Answer"])
			expect([...(yield* storage.list({ prefix: "sent:" })).keys()]).toEqual([
				`sent:${session}:3:message-2`,
			])
		}),
	),
)

it(
	"answers a chat only for a message of it that is still in the turn, also when another one moved on meanwhile",
	check(({ world, owe, take, placed, pass }) =>
		Effect.gen(function* () {
			yield* owe(1)
			world.moved.set(1, null)
			world.turns.set(1, { type: "requires_action" })
			world.approvals = ["tool-1"]
			yield* pass(MINUTE)
			world.turns.set(1, says("For another message"))
			yield* pass(MINUTE)
			expect([world.asked, world.tried]).toEqual([[], []])

			yield* owe(2)
			world.turns.set(2, says("Answer"))
			world.send = () => Effect.succeed({ status: "throttled", retryAfterMs: MINUTE } as const)
			yield* pass(5000)
			const late: Admitted = {
				...taken(2),
				id: "late",
				sent: { seq: 9, receivedAt: 0 },
			}
			world.moved.set(9, 3)
			yield* take(yield* placed(late))
			world.turns.set(3, says("Later"))
			world.send = () => Effect.succeed({ status: "sent" } as const)
			yield* pass(10 * MINUTE)
			expect(world.shown).toEqual(["Answer", "Later"])
			expect(world.reported).toEqual([])
		}),
	),
)

it.each([
	["before the wait of the steered one ends", ["answer", "steer"]],
	["after the wait of the steered one ended", ["steer", "answer"]],
	["when both waits look at the same time", ["both"]],
	["while the chat platform puts it off", ["put off", "steer", "back"]],
] as const)("answers two messages of a chat that share a turn once, %s", (_, steps) =>
	check(({ world, owe, pass }) =>
		Effect.gen(function* () {
			yield* owe(1)
			yield* owe(2)
			for (const step of steps) {
				if (step === "put off") {
					world.send = () =>
						Effect.succeed({ status: "throttled", retryAfterMs: 5 * MINUTE } as const)
				}
				if (step === "back") {
					world.send = () => Effect.succeed({ status: "sent" } as const)
				}
				if (step === "answer" || step === "both" || step === "put off") {
					world.turns.set(1, says("Answer"))
				}
				if (step === "steer" || step === "both") {
					world.turns.set(2, { type: "silent" })
					world.moved.set(2, 1)
				}
				yield* pass(MINUTE)
			}
			yield* pass(25 * 60 * MINUTE)
			expect(world.shown).toEqual(["Answer"])
			expect([world.replied, world.reported]).toEqual([1, []])
		}),
	)(),
)

it(
	"asks for each approval once, and looks for the end soon after a person let the turn go on",
	check(({ world, owe, pass, resume }) =>
		Effect.gen(function* () {
			world.turns.set(1, { type: "requires_action" })
			world.approvals = ["tool-1"]
			yield* owe(1)
			yield* pass(120 * MINUTE)
			world.approvals = ["tool-1", "tool-2"]
			yield* pass(10 * MINUTE)
			expect(world.asked).toEqual(["tool-1", "tool-2"])
			yield* resume(session, 1)
			world.turns.set(1, says("Done"))
			yield* pass(3000)
			expect(world.shown).toEqual(["Done"])
		}),
	),
)

it.each([
	{ state: "done" },
	{ state: "sent" },
	{ state: "failed", part: 0, attempts: 10 },
	{ state: "uncertain", part: 0, attempts: 0 },
])("sends no answer again for a later message of its turn, once its row says %o", (ended) =>
	check(({ world, storage, owe, placed, pass }) =>
		Effect.gen(function* () {
			world.turns.set(1, says("Answer"))
			yield* owe(1)
			yield* pass(MINUTE)
			const rows = yield* storage.list<object>({ prefix: "reply:" })
			expect([...rows.values()]).toEqual([
				{ session, thread: "thread", turn: 1, receivedAt: 0, state: "done" },
			])
			yield* Effect.forEach(rows, ([key, row]) => storage.put(key, { ...row, ...ended }))
			expect(yield* placed(taken(1))).toEqual(taken(1))
			yield* owe(1)
			world.turns.set(2, says("Next"))
			yield* owe(2)
			yield* pass(120 * MINUTE)
			expect(world.shown).toEqual(["Answer", "Next"])
			expect(world.reported).toEqual([])
		}),
	)(),
)

it(
	"forgets a reply whose channel went away in the middle of its send, and reports nothing",
	check(({ world, storage, owe, pass }) =>
		Effect.gen(function* () {
			world.turns.set(1, says("Answer"))
			world.send = () =>
				Effect.suspend(() => {
					world.gone = true
					return Effect.die(new Error("The object stopped."))
				})
			yield* owe(1)
			yield* pass(MINUTE)
			expect(world.tried).toHaveLength(1)
			expect(world.reported).toEqual([])
			expect((yield* storage.list({ prefix: "reply:" })).size).toBe(0)
		}),
	),
)

it.each([
	["sent", "sent", "reply_unconfirmed"],
	["refused", "refused", "reply_unconfirmed"],
] as const)(
	"logs one line for a reply that was %s, though writing it stopped once",
	(_, status, reason) =>
		check(({ world, storage, owe, pass }) =>
			Effect.gen(function* () {
				world.turns.set(1, says("Answer"))
				world.send = () => Effect.succeed({ status } as const)
				world.stops = 1
				yield* owe(1)
				yield* pass(MINUTE)
				expect(world.tried).toHaveLength(1)
				expect([world.replied, world.reported]).toEqual([0, [reason]])
				expect([...(yield* storage.list<object>({ prefix: "reply:" })).values()]).toMatchObject([
					{ state: "done" },
				])
			}),
		)(),
)
