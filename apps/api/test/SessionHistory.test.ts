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
	return { store, append, message, close }
}

describe("session history", () => {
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

	it("looks at a bounded window of events and hands back a cursor for the rest", async () => {
		const { store, append, message, close } = openStore()
		try {
			await message(1, "user.message", "The vault code is MANGO-42.")
			for (let index = 0; index < HISTORY_SCAN_EVENTS; index += 1) {
				await append(2, "agent.tool_use", { name: "read", input: { path: `/f${index}` } })
			}
			const first = store.searchHistory({ terms: ["mango-42"] })
			expect(first.matches).toEqual([])
			expect(first.nextBeforeSeq).toBe(2)
			const second = store.searchHistory({ terms: ["mango-42"], beforeSeq: 2 })
			expect(second.matches.map(({ seq }) => seq)).toEqual([1])
			expect(second.nextBeforeSeq).toBeNull()
		} finally {
			close()
		}
	})

	it("returns a page of matches and continues before the last one", async () => {
		const { store, message, close } = openStore()
		try {
			for (let turn = 1; turn <= HISTORY_SEARCH_MATCHES + 2; turn += 1) {
				await message(turn, "user.message", `report ${turn}`)
			}
			const first = store.searchHistory({ terms: ["report"] })
			expect(first.matches).toHaveLength(HISTORY_SEARCH_MATCHES)
			expect(first.nextBeforeSeq).toBe(3)
			const second = store.searchHistory({ terms: ["report"], beforeSeq: 3 })
			expect(second.matches.map(({ turn }) => turn)).toEqual([2, 1])
			expect(second.nextBeforeSeq).toBeNull()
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
