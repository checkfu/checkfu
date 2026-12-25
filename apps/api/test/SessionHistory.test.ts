import {
	HISTORY_READ_CHARS,
	HISTORY_SCAN_EVENTS,
	HISTORY_SEARCH_MATCHES,
} from "@checkfu/pi/session-protocol"
import { describe, expect, it } from "vitest"
import { MAX_INLINE_TOOL_RESULT_BYTES, makeSessionStore } from "../src/Session/SessionStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

interface EventFields {
	readonly name?: string
	readonly tool_use_id?: string
	readonly input?: { readonly path?: string; readonly command?: string }
	readonly content?: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
}

const openStore = () => {
	const { sql, close } = makeTestDoSql()
	const r2 = new Map<string, Uint8Array>()
	const store = makeSessionStore(sql, {
		spillover: {
			put: async (key, bytes) => {
				r2.set(key, bytes)
			},
			get: async (key) => r2.get(key) ?? null,
		},
	})
	store.initSession({
		sessionId: "sess_history",
		tenantId: "t_1",
		agentId: "agnt_1",
		agentVersion: 1,
		environmentId: "env_1",
		harness: "pi",
		model: "openai/gpt-5",
	})
	let next = 0
	const append = (turn: number, type: string, payload: EventFields) => {
		next += 1
		return store.appendEvent({ eventId: `evt_${next}`, turn, type, payload: { type, ...payload } })
	}
	const message = (turn: number, type: "user.message" | "agent.message", ...texts: Array<string>) =>
		append(turn, type, { content: texts.map((text) => ({ type: "text", text })) })
	return { store, append, message, close, sql }
}

describe("session history", () => {
	it("filters old indexed answers before applying the search limit", async () => {
		const { sql, store, append, message, close } = openStore()
		try {
			await message(1, "user.message", "zebra")
			await append(2, "agent.tool_use", { name: "search_history", tool_use_id: "call" })
			await append(2, "agent.tool_result", {
				tool_use_id: "call",
				content: [{ type: "text", text: "zebra" }],
			})
			sql.exec("CREATE VIRTUAL TABLE history_index USING fts5(body, content='')")
			sql.exec("INSERT INTO history_index_state (id,indexed_seq) VALUES (1,3)")
			sql.exec("INSERT INTO history_index (rowid, body) VALUES (1,'zebra'),(3,'zebra')")
			expect(
				store.searchHistory({ terms: ["zebra"], limit: 1 }).matches.map((hit) => hit.seq),
			).toEqual([1])
		} finally {
			close()
		}
	})
	it("excludes only the matching history tool results across incremental searches", async () => {
		const { store, append, close } = openStore()
		try {
			for (const name of ["search_history", "read_history", "bash"]) {
				await append(1, "agent.tool_use", { name, tool_use_id: name })
			}
			for (const id of ["bash", "read_history", "search_history"]) {
				await append(1, "agent.tool_result", {
					tool_use_id: id,
					content: [{ type: "text", text: "zebra " + id }],
				})
				expect(
					store
						.searchHistory({ terms: ["zebra"], author: "tool" })
						.matches.map((hit) => hit.snippet),
				).toEqual(["zebra bash"])
			}
			expect(store.readHistory({ turn: 1 }).messages.map((message) => message.text)).toEqual([
				"zebra bash",
				"zebra read_history",
				"zebra search_history",
			])
		} finally {
			close()
		}
	})
	it("finds messages holding every word, newest first, with turn, event and author", async () => {
		const { store, append, message, close } = openStore()
		try {
			await message(1, "user.message", "Deploy the PAPAYA service to staging.")
			await append(1, "agent.tool_use", { name: "bash", input: { command: "echo papaya" } })
			await message(1, "agent.message", "Papaya is on staging now.")
			await message(2, "user.message", "Now ship it to production.")
			await message(2, "agent.message", "Shipped papaya to production.")

			const page = store.searchHistory({ terms: ["papaya"] })
			expect(page.matches.map(({ turn, seq, author }) => ({ turn, seq, author }))).toEqual([
				{ turn: 2, seq: 5, author: "agent" },
				{ turn: 1, seq: 3, author: "agent" },
				{ turn: 1, seq: 1, author: "user" },
			])
			expect(page.matches[2]?.snippet).toBe("Deploy the PAPAYA service to staging.")
			expect(page.nextBeforeSeq).toBeNull()

			expect(
				store.searchHistory({ terms: ["papaya", "production"] }).matches.map(({ seq }) => seq),
			).toEqual([5])
			expect(store.searchHistory({ terms: ["echo"] }).matches).toEqual([])
		} finally {
			close()
		}
	})

	it("cuts a snippet around the first word of the query", async () => {
		const { store, message, close } = openStore()
		try {
			await message(1, "agent.message", `${"a".repeat(1000)} needle ${"b".repeat(1000)}`)
			const [match] = store.searchHistory({ terms: ["needle"] }).matches
			expect(match?.snippet).toContain("needle")
			expect(match?.snippet.length).toBeLessThanOrEqual(240)
			expect(match).toMatchObject({ cutBefore: true, cutAfter: true })
		} finally {
			close()
		}
	})

	it("finds a sentence from the first turn of a thousand-turn session, and what was added since", async () => {
		const { store, append, message, close } = openStore()
		try {
			await message(1, "user.message", "The vault code is MANGO-42.")
			for (let turn = 2; turn <= 1000; turn += 1) {
				await message(turn, "user.message", `Step ${turn}: read the next file.`)
				await append(turn, "agent.tool_use", { name: "read", input: { path: `/f${turn}` } })
				await append(turn, "agent.tool_result", {
					content: [{ type: "text", text: `contents of file ${turn}` }],
				})
				await message(turn, "agent.message", `Read file ${turn}.`)
			}
			const first = store.searchHistory({ terms: ["mango-42"] })
			expect(first.matches.map(({ seq, turn, author }) => ({ seq, turn, author }))).toEqual([
				{ seq: 1, turn: 1, author: "user" },
			])
			expect(first.nextBeforeSeq).toBeNull()

			await message(1001, "agent.message", "The vault code changed to MANGO-43.")
			const later = store.searchHistory({ terms: ["mango"] })
			expect(later.matches.map(({ turn }) => turn).toSorted((x, y) => x - y)).toEqual([1, 1001])
		} finally {
			close()
		}
	})

	it("limits a search to tool results, a range of turns and a count, best match first", async () => {
		const { store, append, message, close } = openStore()
		try {
			for (let turn = 1; turn <= HISTORY_SEARCH_MATCHES + 4; turn += 1) {
				await message(turn, "user.message", `deploy report ${turn}`)
				await append(turn, "agent.tool_result", {
					content: [
						{ type: "text", text: `deployed ${turn}; the deploy report says deploying is done` },
					],
				})
			}
			const tools = store.searchHistory({ terms: ["deploy"], author: "tool" })
			expect(tools.matches).toHaveLength(HISTORY_SEARCH_MATCHES)
			expect(new Set(tools.matches.map(({ author }) => author))).toEqual(new Set(["tool"]))

			const range = store.searchHistory({
				terms: ["report"],
				author: "user",
				turnAfter: 2,
				turnBefore: 6,
				limit: 30,
			})
			expect(range.matches.map(({ turn }) => turn).toSorted((x, y) => x - y)).toEqual([3, 4, 5])

			const few = store.searchHistory({ terms: ["deploy"], limit: 2 })
			expect(few.matches).toHaveLength(2)
			expect(few.matches.every(({ author }) => author === "tool")).toBe(true)
		} finally {
			close()
		}
	})

	it("reports spilled messages as unavailable instead of reading them", async () => {
		const { store, message, close } = openStore()
		try {
			await message(1, "agent.message", `kiwi ${"x".repeat(MAX_INLINE_TOOL_RESULT_BYTES)}`)
			await message(1, "user.message", "kiwi again")
			const page = store.searchHistory({ terms: ["kiwi"] })
			expect(page.matches.map(({ seq }) => seq)).toEqual([2])
			expect(page.unavailable).toBe(1)
			expect(store.readHistory({ turn: 1 }).messages).toEqual([
				{ seq: 1, author: "agent", text: null, offset: 0 },
				{ seq: 2, author: "user", text: "kiwi again", offset: 0 },
			])
		} finally {
			close()
		}
	})

	it("counts archived tool results as unavailable, and gives their places to matches it can show", async () => {
		const { store, append, message, close } = openStore()
		const result = (text: string) => ({ content: [{ type: "text" as const, text }] })
		try {
			for (const turn of [1, 2, 3]) {
				store.applyAction({ type: "start_turn", runId: `run_${turn}` })
				await message(turn, "user.message", turn === 1 ? "Weigh one kiwi and one plum." : "More.")
				await append(turn, "agent.tool_use", { name: "bash", tool_use_id: `call_${turn}` })
				await append(turn, "agent.tool_result", result("kiwi"))
				store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
				await append(turn, "session.status_idle", {})
			}
			const before = store.searchHistory({ terms: ["kiwi"], limit: 2 })
			expect(before.matches.map(({ turn }) => turn)).toEqual([3, 2])
			expect(before.unavailable).toBe(0)

			expect(await store.archiveTurns(1)).toBe(4)

			const page = store.searchHistory({ terms: ["kiwi"], limit: 2 })
			expect(page.matches.map(({ turn, author }) => ({ turn, author }))).toEqual([
				{ turn: 3, author: "tool" },
				{ turn: 1, author: "user" },
			])
			expect(page.unavailable).toBe(2)
			expect(store.searchHistory({ terms: ["kiwi"], turnAfter: 1 }).unavailable).toBe(1)
			expect(store.searchHistory({ terms: ["kiwi"], author: "user" }).unavailable).toBe(0)
			expect(store.readHistory({ turn: 1 }).messages).toEqual([
				{ seq: 1, author: "user", text: "Weigh one kiwi and one plum.", offset: 0 },
				{ seq: 3, author: "tool", text: null, offset: 0 },
			])
		} finally {
			close()
		}
	})

	it("reads one turn's messages in order and pages a long one by characters", async () => {
		const { store, append, message, close } = openStore()
		try {
			await message(1, "user.message", "turn one")
			await message(2, "user.message", "Write the long report.")
			await append(2, "agent.tool_use", { name: "bash", input: { command: "ls" } })
			const long = `${"😀".repeat(HISTORY_READ_CHARS - 1)}é${"z".repeat(HISTORY_READ_CHARS + 5)}`
			await message(2, "agent.message", "Part one.", long)
			await message(2, "agent.message", "Done.")
			await message(3, "user.message", "turn three")

			const first = store.readHistory({ turn: 2 })
			expect(first.messages.map(({ seq, author }) => ({ seq, author }))).toEqual([
				{ seq: 2, author: "user" },
				{ seq: 4, author: "agent" },
			])
			expect(first.messages[0]?.text).toBe("Write the long report.")
			const firstPart = first.messages[1]?.text ?? ""
			expect(Array.from(firstPart)).toHaveLength(
				HISTORY_READ_CHARS - Array.from("Write the long report.").length,
			)
			expect(first.next).toEqual({ seq: 4, offset: Array.from(firstPart).length })

			let text = firstPart
			let cursor = first.next
			const pages = []
			while (cursor !== null) {
				const page = store.readHistory({ turn: 2, fromSeq: cursor.seq, offset: cursor.offset })
				pages.push(page)
				text += page.messages.find(({ seq }) => seq === 4)?.text ?? ""
				cursor = page.next
			}
			expect(text).toBe(`Part one.\n${long}`)
			expect(pages.at(-1)?.messages.at(-1)).toEqual({
				seq: 5,
				author: "agent",
				text: "Done.",
				offset: 0,
			})
		} finally {
			close()
		}
	})

	it("reads a turn with many events a window at a time", async () => {
		const { store, append, message, close } = openStore()
		try {
			await message(1, "user.message", "Start.")
			for (let index = 0; index < HISTORY_SCAN_EVENTS; index += 1) {
				await append(1, "agent.tool_use", { name: "read", input: { path: `/f${index}` } })
			}
			await message(1, "agent.message", "Finished.")
			const first = store.readHistory({ turn: 1 })
			expect(first.messages.map(({ text }) => text)).toEqual(["Start."])
			expect(first.next).toEqual({ seq: HISTORY_SCAN_EVENTS + 1, offset: 0 })
			const second = store.readHistory({ turn: 1, fromSeq: first.next?.seq ?? 0, offset: 0 })
			expect(second.messages.map(({ text }) => text)).toEqual(["Finished."])
			expect(second.next).toBeNull()
		} finally {
			close()
		}
	})
})
