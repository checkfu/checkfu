import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { CompactionEntry, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import * as Effect from "effect/Effect"
import { describe, expect, it, vi } from "vitest"
import type { ContextChangeResult } from "../src/Harness/TurnContract.ts"
import { readPiDurableToolEvents, steerPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { changePiContext, exportPiContext } from "../src/Pi/PiTurnHistory.ts"
import type { InMemoryStorage } from "../src/Testing/PiMemory.ts"
import { makeTestObjectState } from "./helpers/DurableObjectState.ts"
import { HISTORY, count, makeProvider, openSession, setUp } from "./helpers/FailingTurns.ts"

type Messages = ReturnType<typeof makeProvider>["contexts"][number]
type State = ReturnType<typeof makeTestObjectState>

const sqlOf = (state: State) => state.state.storage.sql

const rowsOf = (state: State, table: string) => [...sqlOf(state).exec(`SELECT * FROM "${table}"`)]

type Tables = ReadonlyArray<{
	readonly sql: string
	readonly rows: ReturnType<typeof rowsOf>
	readonly name: string
}>

const readTables = (state: State): Tables =>
	[
		...sqlOf(state).exec(
			"SELECT name, type, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid",
		),
	].map(({ name, type, sql }) => ({
		name: String(name),
		sql: String(sql),
		rows: type === "table" ? rowsOf(state, String(name)) : [],
	}))

const stateFrom = (tables: Tables): State => {
	const state = makeTestObjectState("session")
	for (const { name, sql, rows } of tables) {
		sqlOf(state).exec(sql)
		for (const row of rows) {
			const names = Object.keys(row)
			sqlOf(state).exec(
				`INSERT INTO "${name}" (${names.map((column) => `"${column}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
				...Object.values(row),
			)
		}
	}
	return state
}

/** The object's SQLite storage. After `seen.cut` statements the object is gone: every other one is refused. */
const openStorage = async (state: State) => {
	const sql = sqlOf(state)
	const seen = { statements: 0, cut: Number.POSITIVE_INFINITY }
	let lose = () => {}
	const gone = new Promise<"gone">((resolve) => {
		lose = () => resolve("gone")
	})
	const storage = await openDurableObjectSqliteStorage({
		...state.state.storage,
		sql: {
			...sql,
			exec: (query: string, ...bindings: ReadonlyArray<never>) => {
				seen.statements++
				if (seen.statements > seen.cut) {
					lose()
					throw new Error("The object is gone")
				}
				return sql.exec(query, ...bindings)
			},
		},
	})
	return {
		seen,
		gone,
		storage: Object.assign(storage, {
			cancelledOps: new Set<string>(),
			timingValues: state.kvStore,
		}) as unknown as InMemoryStorage,
	}
}

const shown = (messages: Messages | undefined) =>
	(messages ?? []).filter(({ role }) => role !== "system")

const FAILING = `failed-1. ${"y".repeat(5000)}`

type Session = Awaited<ReturnType<typeof setUp>>

/** Five large results fill the window, then the answer breaks off. */
const failTurn = async (session: Session) => {
	session.provider.reads = 1
	session.provider.readsAtOnce = 5
	session.provider.broken = true
	const sent = await session.send(FAILING)
	session.provider.broken = false
	return sent
}

/** The tables of a session that answered every message so far. */
const fullSession = async () => {
	const state = makeTestObjectState("session")
	const session = await setUp((await openStorage(state)).storage)
	const full = { tables: readTables(state), window: session.provider.window + 40_000 }
	await session.close()
	return full
}

type Full = Awaited<ReturnType<typeof fullSession>>

/** Opens the session on `tables`. Pi goes on at once with a turn it had begun, while the provider is still `broken`. */
const open = async (tables: Tables, window: number, broken = false) => {
	const state = stateFrom(tables)
	const opened = await openStorage(state)
	const provider = makeProvider()
	provider.provider.window = window
	provider.provider.broken = broken
	const session = await openSession(provider, opened.storage, { turn: HISTORY, unpublished: [] })
	return { ...provider, ...session, state, opened }
}

/** Waits until the refused statement's transaction is rolled back. */
const rolledBack = () =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, 5)
	})

/** Fails a turn and loses the object `cut` statements after its answer broke off. */
const failAndLose = async ({ tables, window }: Full, cut: number) => {
	const session = await open(tables, window)
	const { opened, provider } = session
	let brokenAt = 0
	provider.onBroken = () => {
		if (brokenAt === 0) {
			brokenAt = opened.seen.statements
			opened.seen.cut = brokenAt + cut
		}
	}
	const result = await Promise.race([failTurn(session).catch(() => opened.gone), opened.gone])
	await rolledBack()
	return { result, tables: readTables(session.state) }
}

const endFailedTurn = async (session: Session) => {
	expect(await session.send(FAILING)).toBe(false)
	session.provider.broken = false
}

const entriesIn = (tables: Tables, text: string): number =>
	tables.flatMap(({ rows }) => rows.filter((row) => String(row["record"]).includes(text))).length

const historyAt = (session: Session, turn: number, unpublished: ReadonlyArray<string>) =>
	Effect.runPromise(
		exportPiContext(session.backend, { turn, unpublishedOperationIds: unpublished }),
	)

const published = (index: number): Messages[number] => ({
	role: "user",
	content: `published-${index}. ${"x".repeat(15_000)}`,
	timestamp: index,
})

/** Puts `messages` into the one entry that starts the context, where a failed turn used to leave them. */
const holdInOneEntry = async (session: Session, messages: Messages) => {
	const conversation = await (await session.backend.pi()).root(BACKGROUND_CONTEXT)
	const write = async (entry: Parameters<typeof conversation.submit>[0]) => {
		await (await conversation.submit(entry, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)
	}
	await write({
		type: "write",
		entry: {
			kind: "test.summary",
			head: "self",
			model: [{ role: "user", content: "dropped", timestamp: 0 }],
		},
	})
	const target = (await conversation.context(BACKGROUND_CONTEXT)).head?.id
	if (target === undefined) {
		throw new Error("The entry must start the context")
	}
	await write({
		type: "write",
		entry: {
			kind: "checkfu.omit_unanswered",
			edits: [{ target, action: "replace", messages: [...messages] }],
		},
	})
}

const callsAndResults = (messages: Messages) => ({
	calls: messages.flatMap((message) =>
		message.role === "assistant"
			? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []))
			: [],
	),
	results: messages.flatMap((message) =>
		message.role === "toolResult" ? [message.toolCallId] : [],
	),
})

/** A session with room left in the window, so that a failing turn makes no summary of its own. */
const shortSession = async () => {
	const provider = makeProvider()
	const session = { ...provider, ...(await openSession(provider)) }
	for (let index = 1; index <= 8; index++) {
		expect(await session.send(`published-${index}. ${"x".repeat(15_000)}`)).toBe(true)
	}
	return session
}

const compactNow = (session: Session): Promise<ContextChangeResult> =>
	Effect.runPromise(changePiContext(session.backend, { _tag: "Compact" }))

/** Sends "asked." and has `steers` messages reach that turn too late: Pi answers them after the turn's own answer. */
const askWithLateMessages = async (
	session: Pick<Session, "backend" | "provider" | "progress" | "send">,
	steers: number,
) => {
	const turn = `turn:${session.progress().turn + 1}`
	const steerIds = Array.from({ length: steers }, (_, index) => `${turn}:steer:${index}`)
	session.provider.script.push("ok", "ok")
	session.provider.onScripted = async (left) => {
		if (left !== 1) {
			return
		}
		for (const [index, steer] of steerIds.entries()) {
			expect(
				await Effect.runPromise(
					steerPiDurableTurn(session.backend, turn, steer, `failed-steer-${index}.`),
				),
			).toBe("steered")
		}
		// The turn ends its late messages under this lock: Pi answers them first.
		void Effect.runPromise(
			session.backend.withLock(
				Effect.forEach(steerIds, (id) => Effect.promise(() => session.backend.wait(id))),
			),
		).catch(() => {})
	}
	return session.send("asked.")
}

describe("the history before a failed turn", () => {
	it("can be summarized again when the failed turn's own results filled the window", async () => {
		const session = await setUp()
		try {
			session.provider.window += 40_000
			session.provider.reads = 1
			session.provider.readsAtOnce = 5
			session.provider.broken = true
			expect(await session.send(`failed-1. ${"y".repeat(5000)}`)).toBe(false)
			session.provider.broken = false
			const before = session.contexts.at(HISTORY - 1)
			expect(await session.send("next-0.")).toBe(true)
			expect(shown(session.contexts.at(-1)).slice(0, -2)).toEqual(shown(before))
			for (let index = 1; index <= 8; index++) {
				expect(await session.send(`next-${index}. ${"z".repeat(8000)}`)).toBe(true)
			}
			const context = session.answered.at(-1)
			expect(count(context, "next-8.")).toBe(1)
			expect(count(context, "failed-")).toBe(0)
		} finally {
			await session.close()
		}
	})

	it("is the same after a loss of the object at any statement after the failure", async () => {
		const full = await fullSession()
		const intact = await open(full.tables, full.window)
		const history = await historyAt(intact, HISTORY, [])
		expect(history).toHaveLength(HISTORY * 2)
		await intact.close()
		const expectHistoryOnce = (messages: Messages | undefined) => {
			expect(shown(messages).slice(0, -1)).toEqual(history)
			expect(shown(messages).at(-1)).toMatchObject({ role: "user", content: "again." })
		}

		const written = new Set<number>()
		for (let cut = 0; ; cut++) {
			const lost = await failAndLose(full, cut)
			written.add(entriesIn(lost.tables, "checkfu.published-history"))

			const next = await open(lost.tables, full.window, true)
			await endFailedTurn(next)
			expect(await next.send("again.")).toBe(true)
			expectHistoryOnce(next.contexts.at(-1))
			await next.close()

			const forked = await open(lost.tables, full.window, true)
			expect(await historyAt(forked, HISTORY, [])).toEqual(history)
			await endFailedTurn(forked)
			expect(await historyAt(forked, HISTORY + 1, [`turn:${HISTORY + 1}`])).toEqual(history)
			expect(await forked.send("again.")).toBe(true)
			expectHistoryOnce(forked.contexts.at(-1))
			await forked.close()

			const compacted = await open(lost.tables, full.window, true)
			// A failed turn that has ended is left out before the compact reads the context.
			expect(await compactNow(compacted)).toBe("changed")
			await endFailedTurn(compacted)
			expect(await compacted.send("again.")).toBe(true)
			const last = JSON.stringify(compacted.contexts.at(-1))
			expect(count(last, "failed-")).toBe(0)
			expect(count(last, `published-${HISTORY}.`)).toBe(1)
			expect(count(last, "published-1.")).toBe(0)
			expect(count(last, "summary-")).toBe(1)
			await compacted.close()
			if (lost.result !== "gone") {
				break
			}
		}
		expect(written).toEqual(new Set([0, 27]))
	}, 60_000)

	it("keeps images, signed thoughts, and every call beside its results", async () => {
		const provider = makeProvider()
		const session = { ...provider, ...(await openSession(provider)) }
		try {
			for (let index = 1; index <= 8; index++) {
				expect(await session.send(`published-${index}. ${"x".repeat(15_000)}`)).toBe(true)
			}
			session.provider.reads = 1
			session.provider.readsAtOnce = 5
			expect(await session.send("published-9.")).toBe(true)
			expect(await session.send("published-10.")).toBe(true)
			const before = shown(session.contexts.at(-1))
			const held = callsAndResults(before)
			expect(held.calls).toHaveLength(5)
			expect(held.results).toEqual(held.calls)
			expect(count(JSON.stringify(before), '"signed-thought"')).toBe(1)
			expect(count(JSON.stringify(before), '"image/png"')).toBe(5)

			session.provider.window = (session.answered.at(-1)?.length ?? 0) + 40_000
			expect(await failTurn(session)).toBe(false)
			const paid = session.summaries.length
			expect(paid).toBeGreaterThan(0)
			expect(await session.send("next-0.")).toBe(true)
			expect(shown(session.contexts.at(-1)).slice(0, before.length)).toEqual(before)

			for (let index = 1; index <= 12; index++) {
				expect(await session.send(`next-${index}. ${"z".repeat(15_000)}`)).toBe(true)
				const { calls, results } = callsAndResults(session.contexts.at(-1) ?? [])
				expect(results).toEqual(calls)
			}
			expect(session.summaries.length).toBeGreaterThan(paid)
		} finally {
			await session.close()
		}
	})

	it("is taken out of the one entry an earlier version left it in, after a loss at any statement too", async () => {
		const state = makeTestObjectState("session")
		const provider = makeProvider()
		const stuck = {
			...provider,
			...(await openSession(provider, (await openStorage(state)).storage)),
		}
		expect(await stuck.send("first.")).toBe(true)
		const history = Array.from({ length: HISTORY }, (_, index) => published(index + 1))
		await holdInOneEntry(stuck, history)
		stuck.provider.broken = true
		expect(await stuck.send("failed-1.")).toBe(false)
		const tables = readTables(state)
		const progress = stuck.progress()
		await stuck.close()

		const written = new Set<number>()
		for (let cut = 0; ; cut++) {
			const lostState = stateFrom(tables)
			const opened = await openStorage(lostState)
			const lostProvider = makeProvider()
			const lost = await openSession(lostProvider, opened.storage, progress)
			opened.seen.cut = opened.seen.statements + cut
			await Promise.race([lost.send("again.").catch(() => opened.gone), opened.gone])
			await rolledBack()
			const left = readTables(lostState)
			// The message itself is in: the history was written before it.
			if (entriesIn(left, "again.") > 0) {
				break
			}
			written.add(entriesIn(left, "checkfu.published-history"))

			const nextProvider = makeProvider()
			const next = await openSession(
				nextProvider,
				(await openStorage(stateFrom(left))).storage,
				progress,
			)
			expect(await next.send("again.")).toBe(true)
			const context = shown(nextProvider.contexts.at(-1))
			expect(context.slice(0, -1)).toEqual(history)
			expect(context.at(-1)).toMatchObject({ role: "user", content: "again." })
			await next.close()
		}
		expect(written).toEqual(new Set([0, 27]))
	}, 60_000)

	it("is summarized without a gap when that one entry held more than 1 MiB", async () => {
		const provider = makeProvider()
		const session = { ...provider, ...(await openSession(provider)) }
		try {
			expect(await session.send("first.")).toBe(true)
			await holdInOneEntry(
				session,
				Array.from({ length: 80 }, (_, index) => published(index + 1)),
			)
			session.provider.broken = true
			expect(await session.send("failed-1.")).toBe(false)
			session.provider.broken = false
			const paid = session.summaries.length
			expect(await session.send("next-1.")).toBe(true)
			expect(session.summaries.length).toBeGreaterThan(paid)
			const seen = `${session.summaries.slice(paid).join("")}${session.answered.at(-1)}`
			for (let index = 1; index <= 80; index++) {
				expect(count(seen, `published-${index}.`)).toBe(1)
			}
			expect(count(session.answered.at(-1), "published-80.")).toBe(1)
			expect(count(seen, "failed-")).toBe(0)
		} finally {
			await session.close()
		}
	})

	it.each(["summary", "reset"] as const)(
		"leaves the failed turn out when a %s lands while the history is written",
		async (landing) => {
			const session = await setUp()
			try {
				session.provider.window += 40_000
				const before = shown(session.contexts.at(-1))
				const pi = await session.backend.pi()
				const conversationOf = pi.conversation.bind(pi)
				let landed = 0
				let broken = false
				session.provider.onBroken = () => {
					broken = true
				}
				pi.conversation = async (...args) => {
					const conversation = await conversationOf(...args)
					if (conversation === undefined) {
						return undefined
					}
					const contextOf = conversation.context.bind(conversation)
					conversation.context = async (context, options) => {
						const view = await contextOf(context, options)
						// Once the turn has failed, only the history before it is read at an entry.
						if (broken && options?.at !== undefined && landed === 0) {
							landed++
							if (landing === "reset") {
								await conversation.reset("fresh start", BACKGROUND_CONTEXT)
								return view
							}
							const summary = await conversation.submit(
								{
									type: "write",
									entry: {
										kind: CompactionEntry.kind,
										head: "self",
										model: [{ role: "user", content: "other summary of failed-1.", timestamp: 0 }],
									},
								},
								BACKGROUND_CONTEXT,
							)
							await summary.wait(BACKGROUND_CONTEXT)
						}
						return view
					}
					return conversation
				}
				expect(await failTurn(session)).toBe(false)
				expect(landed).toBe(1)
				expect(await session.send("again.")).toBe(true)
				if (landing === "summary") {
					expect(shown(session.contexts.at(-1)).slice(0, before.length)).toEqual(before)
				} else {
					expect(count(session.answered.at(-1), "fresh start")).toBe(1)
					expect(count(session.answered.at(-1), "published-")).toBe(0)
				}
				expect(count(session.answered.at(-1), "failed-")).toBe(0)
			} finally {
				await session.close()
			}
		},
	)

	it("refuses a compact while a turn runs, pays nothing for it, and takes it once the turn has failed", async () => {
		const session = await shortSession()
		try {
			let compact: Promise<ContextChangeResult> | undefined
			session.provider.onBroken = () => {
				compact = compactNow(session)
			}
			expect(await failTurn(session)).toBe(false)
			expect(await compact).toBe("running")
			expect(session.summaries).toHaveLength(0)

			expect(await compactNow(session)).toBe("changed")
			expect(session.summaries).toHaveLength(1)
			expect(count(session.summaries[0], "published-1.")).toBe(1)
			expect(count(session.summaries[0], "failed-")).toBe(0)
			expect(await session.send("again.")).toBe(true)
			expect(count(session.answered.at(-1), "failed-")).toBe(0)
		} finally {
			await session.close()
		}
	})

	it("leaves a message that waits in a running turn alone when the context is read", async () => {
		const session = await shortSession()
		try {
			const turn = session.progress().turn + 1
			let read: Promise<unknown> | undefined
			session.provider.script.push("reads", "ok")
			session.provider.onScripted = async (left) => {
				if (left !== 1) {
					return
				}
				const operation = `turn:${turn}`
				expect(
					await Effect.runPromise(
						steerPiDurableTurn(session.backend, operation, `${operation}:steer:0`, "waiting-1."),
					),
				).toBe("steered")
				read = Effect.runPromise(
					exportPiContext(session.backend, { turn, unpublishedOperationIds: [] }),
				)
				await read
			}
			expect(await session.send("asked.")).toBe(true)
			expect(await read).not.toBeNull()
			expect(count(session.answered.at(-1), "waiting-1.")).toBe(1)
		} finally {
			await session.close()
		}
	})

	it.each(["after the turn", "while the turn runs"] as const)(
		"keeps the summary of a compact taken before a turn that fails, made %s",
		async (made) => {
			const session = await shortSession()
			let release = () => {}
			try {
				session.provider.beforeSummary = () =>
					new Promise<void>((resolve) => {
						release = resolve
					})
				const compact = compactNow(session)
				await vi.waitFor(() => expect(session.summaries).toHaveLength(1))
				if (made === "while the turn runs") {
					session.provider.script.push("reads", "reads")
					session.provider.onScripted = async (left) => {
						if (left === 1) {
							release()
							const pi = await session.backend.pi()
							await vi.waitFor(async () => {
								const live = await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
								expect(live?.compactions ?? []).toHaveLength(0)
							})
						}
					}
				}
				expect(await failTurn(session)).toBe(false)
				release()
				expect(await compact).toBe("changed")
				const conversation = await (
					await session.backend.pi()
				).conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
				const starts = async () => (await conversation?.context(BACKGROUND_CONTEXT))?.head
				const summary = await starts()
				expect(summary !== undefined && CompactionEntry.is(summary)).toBe(true)

				expect(await session.send("again.")).toBe(true)
				expect((await starts())?.id).toBe(summary?.id)
				expect(session.summaries).toHaveLength(1)
				const context = session.answered.at(-1)
				expect(count(context, "summary-1.")).toBe(1)
				expect(count(context, "published-1.")).toBe(0)
				expect(count(context, "published-8.")).toBe(1)
				expect(count(context, "failed-")).toBe(0)
				for (let index = 1; index <= 8; index++) {
					expect(count(`${session.summaries[0]}${context}`, `published-${index}.`)).toBe(1)
				}
			} finally {
				release()
				await session.close()
			}
		},
	)

	it.each([
		["one late message to a turn without an answer", 1, false],
		["two late messages to a turn without an answer", 2, false],
		["two late messages to an answered turn", 2, true],
	] as const)("leaves out what %s did, whoever summarized it", async (_, steers, answered) => {
		const session = await setUp()
		try {
			session.provider.window += 40_000
			session.provider.readsAtOnce = 5
			const before = shown(session.contexts.at(-1))
			const turn = `turn:${HISTORY + 1}`
			const steerIds = Array.from({ length: steers }, (_steer, index) => `${turn}:steer:${index}`)
			const main = answered ? (["ok"] as const) : (["reads", "empty", "empty", "empty"] as const)
			const late = ["reads", "ok"] as const
			session.provider.script.push(...main, ...late)
			let ended: Promise<unknown> | undefined
			session.provider.onScripted = async (left) => {
				if (left !== late.length) {
					return
				}
				for (const [index, steer] of steerIds.entries()) {
					expect(
						await Effect.runPromise(
							steerPiDurableTurn(session.backend, turn, steer, `failed-steer-${index}.`),
						),
					).toBe("steered")
				}
				// The turn ends its late messages under this lock: Pi answers them first.
				ended = Effect.runPromise(
					session.backend.withLock(
						Effect.forEach(steerIds, (id) => Effect.promise(() => session.backend.wait(id))),
					),
				)
			}
			expect(await session.send(answered ? "asked." : "failed-1.")).toBe(answered)
			expect(await ended).toEqual(steerIds.map(() => ({ status: "done" })))
			expect(session.provider.script).toEqual([])
			expect(session.summaries.length).toBeGreaterThanOrEqual(answered ? 1 : 2)

			expect(await session.send("again.")).toBe(true)
			const context = shown(session.contexts.at(-1))
			expect(context.slice(0, before.length)).toEqual(before)
			expect(count(session.answered.at(-1), "failed-")).toBe(0)
			expect(count(session.answered.at(-1), "asked.")).toBe(answered ? 1 : 0)
		} finally {
			await session.close()
		}
	})

	it("leaves two late messages out while a compact runs, and keeps its summary", async () => {
		const session = await shortSession()
		let release = () => {}
		try {
			session.provider.beforeSummary = () =>
				new Promise<void>((resolve) => {
					release = resolve
				})
			const compact = compactNow(session)
			await vi.waitFor(() => expect(session.summaries).toHaveLength(1))
			expect(await askWithLateMessages(session, 2)).toBe(true)
			expect(count(session.answered.at(-1), "failed-steer-")).toBe(2)
			release()
			expect(await compact).toBe("changed")

			expect(await session.send("again.")).toBe(true)
			const context = session.answered.at(-1)
			expect(session.summaries).toHaveLength(1)
			expect(count(context, "summary-1.")).toBe(1)
			expect(count(context, "published-8.")).toBe(1)
			expect(count(context, "asked.")).toBe(1)
			expect(count(context, "failed-steer-")).toBe(0)
		} finally {
			release()
			await session.close()
		}
	})

	it("leaves a late message out of the next turn after a loss at any statement since it was answered", async () => {
		const first = makeTestObjectState("session")
		const provider = makeProvider()
		const base = await openSession(provider, (await openStorage(first)).storage)
		expect(await base.send("published-1.")).toBe(true)
		const tables = readTables(first)
		await base.close()

		const leaked: Array<number> = []
		let cut = 0
		for (let lost = true; lost; cut++) {
			const state = stateFrom(tables)
			const opened = await openStorage(state)
			const scripted = makeProvider()
			const session = {
				...scripted,
				...(await openSession(scripted, opened.storage, { turn: 1, unpublished: [] })),
			}
			const asked = askWithLateMessages(session, 1)
			const steer = session.provider.onScripted
			session.provider.onScripted = async (left) => {
				await steer(left)
				if (left === 0) {
					opened.seen.cut = opened.seen.statements + cut
				}
			}
			lost = (await Promise.race([asked.catch(() => opened.gone), opened.gone])) === "gone"
			await rolledBack()

			const again = makeProvider()
			const next = await openSession(
				again,
				(await openStorage(stateFrom(readTables(state)))).storage,
				{
					turn: 2,
					unpublished: [],
				},
			)
			expect(await next.send("again.")).toBe(true)
			const context = again.answered.at(-1)
			expect(count(context, "asked.")).toBe(1)
			expect(count(context, "again.")).toBe(1)
			if (count(context, "failed-steer-") > 0) {
				leaked.push(cut)
			}
			await next.close()
		}
		expect(cut).toBeGreaterThan(10)
		expect(leaked).toEqual([])
	}, 60_000)

	it.each(["fork", "next turn"] as const)(
		"leaves a failed turn out of the %s when an earlier version's omission still waits",
		async (reader) => {
			const state = makeTestObjectState("session")
			const opened = await openStorage(state)
			const first = makeProvider()
			const lost = await openSession(first, opened.storage)
			expect(await lost.send("published-1.")).toBe(true)
			const turn = "turn:2"
			const omission = `omit:${turn}`
			first.provider.script.push("reads", "empty", "empty", "empty", "ok")
			first.provider.onScripted = async (left) => {
				if (left === 1) {
					const steer = `${turn}:steer:0`
					await Effect.runPromise(steerPiDurableTurn(lost.backend, turn, steer, "late."))
					// The turn ends its late messages under this lock: Pi answers them first.
					void Effect.runPromise(
						lost.backend.withLock(Effect.promise(() => lost.backend.wait(steer))),
					).catch(() => {})
				}
				if (left === 0) {
					const pi = await lost.backend.pi()
					const target = await pi.commit(async (tx) => {
						const record = await tx.submissionByRequest(ROOT_CONVERSATION_ID, turn)
						return record?.type === "input" ? record.entry : undefined
					}, BACKGROUND_CONTEXT)
					if (target === undefined) {
						throw new Error("The turn must have its message")
					}
					await (
						await pi.root(BACKGROUND_CONTEXT)
					).submit(
						{
							type: "write",
							requestId: omission,
							entry: { kind: "checkfu.omit_unanswered", edits: [{ target, action: "omit" }] },
						},
						BACKGROUND_CONTEXT,
					)
					opened.seen.cut = opened.seen.statements
				}
			}
			await Promise.race([lost.send("failed-1.").catch(() => opened.gone), opened.gone])
			await rolledBack()

			const again = makeProvider()
			const session = await openSession(
				again,
				(await openStorage(stateFrom(readTables(state)))).storage,
				{ turn: 2, unpublished: [turn] },
			)
			try {
				const status = async () =>
					(
						await (
							await session.backend.pi()
						).commit(
							(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, omission),
							BACKGROUND_CONTEXT,
						)
					)?.status
				expect(await status()).toBe("queued")
				let context: string | undefined
				if (reader === "fork") {
					context = JSON.stringify(
						await Effect.runPromise(
							exportPiContext(session.backend, { turn: 2, unpublishedOperationIds: [turn] }),
						),
					)
				} else {
					expect(await session.send("again.")).toBe(true)
					context = again.answered.at(-1)
				}
				expect(await status()).toBe("done")
				expect(count(context, "published-1.")).toBe(1)
				expect(count(context, "failed-1.")).toBe(0)
			} finally {
				await session.close()
			}
		},
	)

	it.each([
		["a reset with a summary", { _tag: "Reset", summary: "Start here." }, 0],
		["a reset without a summary", { _tag: "Reset" }, 0],
		["no reset", undefined, 1],
	] as const)(
		"leaves out a waiting message whose own run failed, after %s in its turn",
		async (_, reset, published) => {
			const provider = makeProvider()
			const session = { ...provider, ...(await openSession(provider)) }
			try {
				expect(await session.send("published-1.")).toBe(true)
				const turn = "turn:2"
				const steer = `${turn}:steer:0`
				session.provider.script.push("reads", "reads")
				let ended: Promise<unknown> | undefined
				session.provider.onScripted = async (left) => {
					if (left !== 1) {
						return
					}
					await Effect.runPromise(steerPiDurableTurn(session.backend, turn, steer, "late."))
					if (reset !== undefined) {
						await Effect.runPromise(changePiContext(session.backend, reset))
					}
					session.provider.broken = true
					// The turn ends its late messages under this lock: their run fails first.
					ended = Effect.runPromise(
						session.backend.withLock(Effect.promise(() => session.backend.wait(steer))),
					)
				}
				expect(await session.send("failed-1.")).toBe(false)
				expect(await ended).toMatchObject({ status: "unanswered", reason: "model_error" })
				const events = await Effect.runPromise(readPiDurableToolEvents(session.backend, turn))
				expect(events).toHaveLength(reset === undefined ? 4 : 2)
				session.provider.broken = false

				expect(await session.send("late.")).toBe(true)
				const context = session.answered.at(-1)
				expect({
					late: count(context, "late."),
					work: count(context, "failed-turn-file"),
					failed: count(context, "failed-1."),
					published: count(context, "published-1."),
				}).toEqual({ late: 1, work: 0, failed: 0, published })
			} finally {
				await session.close()
			}
		},
	)

	it.each([
		["with", { _tag: "Reset", summary: "Start here." }],
		["without", { _tag: "Reset" }],
	] as const)(
		"leaves the next turn to answer a waiting message Pi answered after a reset %s a summary",
		async (_, reset) => {
			const provider = makeProvider()
			const session = { ...provider, ...(await openSession(provider)) }
			try {
				const turn = "turn:1"
				const steer = `${turn}:steer:0`
				session.provider.script.push("reads", "reads", "ok")
				let ended: Promise<unknown> | undefined
				session.provider.onScripted = async (left) => {
					if (left === 2) {
						await Effect.runPromise(steerPiDurableTurn(session.backend, turn, steer, "late."))
						await Effect.runPromise(changePiContext(session.backend, reset))
						// The turn ends its late messages under this lock: Pi answers them first.
						ended = Effect.runPromise(
							session.backend.withLock(Effect.promise(() => session.backend.wait(steer))),
						)
					}
				}
				expect(await session.send("asked.")).toBe(false)
				expect(await ended).toEqual({ status: "done" })

				expect(await session.send("late.")).toBe(true)
				const context = session.answered.at(-1)
				expect(count(context, "late.")).toBe(1)
				expect(count(context, "failed-turn-file")).toBe(0)
				expect(count(context, "Start here.")).toBe("summary" in reset ? 1 : 0)
			} finally {
				await session.close()
			}
		},
	)

	it("keeps the work after a message the turn took in, when a reset then ends the turn", async () => {
		const provider = makeProvider()
		const session = { ...provider, ...(await openSession(provider)) }
		try {
			const turn = "turn:1"
			session.provider.script.push("reads", "reads")
			session.provider.onScripted = async (left) => {
				if (left === 1) {
					await Effect.runPromise(
						steerPiDurableTurn(session.backend, turn, `${turn}:steer:0`, "taken in."),
					)
				} else {
					await Effect.runPromise(changePiContext(session.backend, { _tag: "Reset" }))
				}
			}
			expect(await session.send("asked.")).toBe(false)
			expect(count(session.answered.at(-1), "taken in.")).toBe(1)
			const events = await Effect.runPromise(readPiDurableToolEvents(session.backend, turn))
			expect(events).toHaveLength(4)

			expect(await session.send("again.")).toBe(true)
			expect(count(session.answered.at(-1), "taken in.")).toBe(0)
		} finally {
			await session.close()
		}
	})

	it("shows a turn no tool calls of a message that Pi answers after a reset in that turn", async () => {
		const provider = makeProvider()
		const session = { ...provider, ...(await openSession(provider)) }
		try {
			const turn = "turn:1"
			const steer = `${turn}:steer:0`
			session.provider.script.push("reads", "reads", "ok")
			let ended: Promise<unknown> | undefined
			let shownMeanwhile: number | undefined
			session.provider.onScripted = async (left) => {
				if (left === 2) {
					await Effect.runPromise(steerPiDurableTurn(session.backend, turn, steer, "late."))
					await Effect.runPromise(
						changePiContext(session.backend, { _tag: "Reset", summary: "Start here." }),
					)
					// The turn ends its late messages under this lock: Pi answers them first.
					ended = Effect.runPromise(
						session.backend.withLock(Effect.promise(() => session.backend.wait(steer))),
					)
				}
				if (left === 0) {
					const events = await Effect.runPromise(readPiDurableToolEvents(session.backend, turn))
					shownMeanwhile = events.length
				}
			}
			expect(await session.send("asked.")).toBe(false)
			await ended
			const events = await Effect.runPromise(readPiDurableToolEvents(session.backend, turn))
			expect(events.map(({ type }) => type)).toEqual(["tool_use", "tool_result"])
			expect(shownMeanwhile).toBe(events.length)
		} finally {
			await session.close()
		}
	})

	it("keeps a reset placed in a turn, when a message that waited in it made a summary of its own", async () => {
		const session = await setUp()
		try {
			session.provider.window += 40_000
			session.provider.readsAtOnce = 5
			const turn = `turn:${HISTORY + 1}`
			const steer = `${turn}:steer:0`
			session.provider.script.push("reads", "reads", "ok")
			let ended: Promise<unknown> | undefined
			let reset: Promise<ContextChangeResult> | undefined
			session.provider.onScripted = async (left) => {
				if (left !== 2) {
					return
				}
				expect(
					await Effect.runPromise(
						steerPiDurableTurn(session.backend, turn, steer, "failed-steer-0."),
					),
				).toBe("steered")
				reset = Effect.runPromise(
					changePiContext(session.backend, {
						_tag: "Reset",
						summary: `Start here. ${"z".repeat(300_000)}`,
					}),
				)
				await reset
				// The turn ends its late messages under this lock: Pi answers them first.
				ended = Effect.runPromise(
					session.backend.withLock(Effect.promise(() => session.backend.wait(steer))),
				)
			}
			expect(await session.send("failed-1.")).toBe(false)
			expect(await reset).toBe("changed")
			await ended
			const summaries = session.summaries.length

			session.provider.window = Number.POSITIVE_INFINITY
			expect(await session.send("again.")).toBe(true)
			const context = session.answered.at(-1)
			expect({
				summaries: summaries > 0,
				reset: count(context, "Start here."),
				before: count(context, `published-${HISTORY}.`),
				failed: count(context, "failed-"),
			}).toEqual({ summaries: true, reset: 1, before: 0, failed: 0 })
		} finally {
			await session.close()
		}
	})
})
