import { describe, expect, it } from "vitest"
import { builtinPermission, disabledBuiltinTools } from "../src/Protocol/BuiltinTools.ts"
import { historyExtension } from "../src/Pi/PiHistory.ts"
import type { HistoryReadInput, HistorySearchInput, PiHistory } from "../src/Protocol/History.ts"

const recording = () => {
	const searches: Array<HistorySearchInput> = []
	const reads: Array<HistoryReadInput> = []
	const history: PiHistory = {
		search: async (input) => {
			searches.push(input)
			return {
				matches: [
					{
						seq: 41,
						turn: 3,
						author: "user",
						snippet: "the launch\ncode is PAPAYA-7",
						cutBefore: true,
						cutAfter: false,
					},
				],
				unavailable: 2,
				nextBeforeSeq: 41,
			}
		},
		read: async (input) => {
			reads.push(input)
			return {
				turn: input.turn,
				messages: [
					{ seq: 40, author: "user", text: "What is the launch code?", offset: 0 },
					{ seq: 44, author: "agent", text: null, offset: 0 },
					{ seq: 45, author: "agent", text: "It is PAPAYA-7.", offset: 120 },
				],
				next: { seq: 45, offset: 200 },
			}
		},
	}
	const [search, read] = historyExtension(history).tools ?? []
	if (search === undefined || read === undefined) {
		throw new Error("Expected both history tools.")
	}
	return {
		searches,
		reads,
		names: [search.name, read.name],
		search: (args: { readonly query: string; readonly cursor?: string }) =>
			search.execute(args, {} as never, {} as never),
		read: (args: { readonly turn: number; readonly cursor?: string }) =>
			read.execute(args, {} as never, {} as never),
	}
}

const textOf = (result: unknown): string =>
	(result as { readonly output: ReadonlyArray<{ readonly text: string }> }).output
		.map(({ text }) => text)
		.join("")

describe("history tools", () => {
	it("requires an explicit opt-in to search or read other sessions", () => {
		for (const name of ["history_search", "history_read"]) {
			expect(builtinPermission(undefined, name)).toBeNull()
			expect(builtinPermission({ default: { enabled: true } }, name)).toBeNull()
			expect(builtinPermission({ tools: { [name]: { enabled: true } } }, name)).toBe("allow")
		}
	})
	it("are on unless the agent's toolset turns them off", () => {
		expect(builtinPermission(undefined, "search_history")).toBe("allow")
		expect(builtinPermission(undefined, "read_history")).toBe("allow")
		expect(disabledBuiltinTools({ default: { enabled: false } })).toContain("search_history")
		expect(disabledBuiltinTools({ tools: { read_history: { enabled: false } } })).toContain(
			"read_history",
		)
	})

	it("searches by lowercased words and hands the cursor back", async () => {
		const tools = recording()
		expect(tools.names).toEqual(["search_history", "read_history"])
		const result = await tools.search({ query: "  Launch   CODE ", cursor: "90" })
		expect(tools.searches).toEqual([{ terms: ["launch", "code"], beforeSeq: 90 }])
		expect(textOf(result)).toBe(
			[
				"[turn 3, event 41, user] …the launch code is PAPAYA-7",
				"2 message(s) or tool result(s) here could not be searched: they are too large, or were archived with an older turn.",
				'Earlier history is not searched yet: call search_history with the same query and cursor "41".',
			].join("\n"),
		)
	})

	it("does not say that the whole history was searched when a part could not be", async () => {
		const [search] =
			historyExtension({
				search: async () => ({ matches: [], unavailable: 1, nextBeforeSeq: null }),
				read: () => Promise.reject(new Error("unused")),
			}).tools ?? []
		expect(textOf(await search?.execute({ query: "kiwi" }, {} as never, {} as never))).toBe(
			[
				"No matches in this part of the session's history.",
				"1 message(s) or tool result(s) here could not be searched: they are too large, or were archived with an older turn.",
				"Everything else in the history has been searched.",
			].join("\n"),
		)
	})

	it("refuses an empty query or a cursor it did not issue", async () => {
		const tools = recording()
		expect(await tools.search({ query: "   " })).toMatchObject({ isError: true })
		expect(await tools.search({ query: "code", cursor: "4:0" })).toMatchObject({ isError: true })
		expect(await tools.read({ turn: 2, cursor: "41" })).toMatchObject({ isError: true })
		expect(tools.searches).toEqual([])
		expect(tools.reads).toEqual([])
	})

	it("reads a turn from a cursor and says where it continues", async () => {
		const tools = recording()
		const result = await tools.read({ turn: 3, cursor: "45:120" })
		expect(tools.reads).toEqual([{ turn: 3, fromSeq: 45, offset: 120 }])
		expect(textOf(result)).toBe(
			[
				"[turn 3, event 40, user]\nWhat is the launch code?",
				"[turn 3, event 44, agent]\n(This entry cannot be read here: it is too large, or was archived with its turn.)",
				"[turn 3, event 45, agent, from character 120]\nIt is PAPAYA-7.",
				'Turn 3 continues: call read_history with turn 3 and cursor "45:200".',
			].join("\n\n"),
		)
	})

	it("tells the model when the log cannot be read", async () => {
		const [search] =
			historyExtension({
				search: () => Promise.reject(new Error("object unreachable")),
				read: () => Promise.reject(new Error("object unreachable")),
			}).tools ?? []
		const result = await search?.execute({ query: "x" }, {} as never, {} as never)
		expect(result).toMatchObject({ isError: true })
		expect(textOf(result)).toContain("object unreachable")
	})
})
