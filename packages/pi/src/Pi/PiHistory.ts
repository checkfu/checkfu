import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import type { Extension, ToolExecutionResult } from "@earendil-works/pi-durable"
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema"
import {
	HISTORY_AUTHORS,
	HISTORY_MAX_QUERY_CHARS,
	HISTORY_MAX_SEARCH_MATCHES,
	HISTORY_MAX_TERMS,
	HISTORY_READ_CHARS,
	HISTORY_SEARCH_MATCHES,
	READ_HISTORY_TOOL,
	SEARCH_HISTORY_TOOL,
} from "../Protocol/History.ts"
import type { HistorySearchPage, HistoryTurnPage, PiHistory } from "../Protocol/History.ts"

/** Name of the Pi extension that adds the history tools. */
const HISTORY_EXTENSION = "checkfu.history"

const SEARCH_CURSOR = /^[1-9][0-9]{0,15}$/u
const READ_CURSOR = /^([1-9][0-9]{0,15}):([0-9]{1,15})$/u

const text = (value: string, isError = false): ToolExecutionResult => ({
	output: [{ type: "text", text: value }],
	isError,
})

/** The query's lowercased terms, or undefined when it has none. */
const historyTerms = (query: string): ReadonlyArray<string> | undefined => {
	const terms = query
		.toLowerCase()
		.split(/\s+/u)
		.filter((term) => term.length > 0)
	return terms.length === 0 ? undefined : terms.slice(0, HISTORY_MAX_TERMS)
}

/** Renders a page of history search matches as the tool result text. */
const formatSearchPage = (page: HistorySearchPage): string => {
	const lines = page.matches.map(
		(match) =>
			`[turn ${match.turn}, event ${match.seq}, ${match.author}] ${match.cutBefore ? "…" : ""}${match.snippet.replaceAll(/\s+/gu, " ")}${match.cutAfter ? "…" : ""}`,
	)
	if (lines.length === 0) {
		lines.push("No matches in this part of the session's history.")
	}
	if (page.unavailable > 0) {
		lines.push(
			`${page.unavailable} message(s) or tool result(s) here could not be searched: they are too large, or were archived with an older turn.`,
		)
	}
	lines.push(
		page.nextBeforeSeq === null
			? page.unavailable > 0
				? "Everything else in the history has been searched."
				: "The whole history has been searched."
			: `Earlier history is not searched yet: call ${SEARCH_HISTORY_TOOL} with the same query and cursor "${page.nextBeforeSeq}".`,
	)
	return lines.join("\n")
}

/** Renders a page of one turn's messages as the tool result text. */
const formatTurnPage = (page: HistoryTurnPage): string => {
	const parts = page.messages.map((message) => {
		const heading = `[turn ${page.turn}, event ${message.seq}, ${message.author}${message.offset > 0 ? `, from character ${message.offset}` : ""}]`
		return message.text === null
			? `${heading}\n(This entry cannot be read here: it is too large, or was archived with its turn.)`
			: `${heading}\n${message.text}`
	})
	if (parts.length === 0) {
		parts.push(`No messages or tool results in this part of turn ${page.turn}.`)
	}
	parts.push(
		page.next === null
			? `End of turn ${page.turn}.`
			: `Turn ${page.turn} continues: call ${READ_HISTORY_TOOL} with turn ${page.turn} and cursor "${page.next.seq}:${page.next.offset}".`,
	)
	return parts.join("\n\n")
}

const failed = (name: string, error: unknown): ToolExecutionResult =>
	text(
		`${name} could not read the session's history: ${error instanceof Error ? error.message : String(error)}`,
		true,
	)

const sharedTools = (lookup: NonNullable<PiHistory["shared"]>) => {
	const read = async (input: Parameters<typeof lookup>[0]) => {
		try {
			const result = await lookup(input)
			return result === null
				? text("No history grant or matching passage for this session and actor.", true)
				: text(result)
		} catch {
			return text("Shared history is unavailable.", true)
		}
	}
	return [
		defineTool({
			name: "history_search",
			description:
				"Search the earlier sessions shared with this session for the current person. Use history_read with a returned session_id and seq to read the passage.",
			parameters: obj({
				query: str({
					description: "Words to find.",
					minLength: 1,
					maxLength: HISTORY_MAX_QUERY_CHARS,
				}),
			}),
			replay: "safe",
			execute: async (args) =>
				args.query.trim() ? read({ query: args.query }) : text("Enter words to search for.", true),
		}),
		defineTool({
			name: "history_read",
			description: "Read a passage found by history_search.",
			parameters: obj({
				session: str({ description: "The session_id from history_search.", minLength: 1 }),
				seq: int({ description: "The event sequence from history_search.", minimum: 1 }),
			}),
			replay: "safe",
			execute: (args) => read({ session: args.session, seq: args.seq }),
		}),
	]
}

/** `search_history` and `read_history` over one session's event log. */
export const historyExtension = (history: PiHistory): Extension =>
	defineExtension({
		name: HISTORY_EXTENSION,
		tools: [
			defineTool({
				name: SEARCH_HISTORY_TOOL,
				description: `Search this whole session's earlier user and agent messages and tool results, including ones no longer in your context. An entry matches when it holds every word of the query or a word of the same stem, ignoring case. Returns up to ${HISTORY_SEARCH_MATCHES} matches (limit, up to ${HISTORY_MAX_SEARCH_MATCHES}), best first, each with its turn, event number, author and a short excerpt; read around a match with ${READ_HISTORY_TOOL}. Entries that are too large and tool results archived with an older turn cannot be searched; the answer says how many there are.`,
				parameters: obj({
					query: str({
						description: "Words to find.",
						minLength: 1,
						maxLength: HISTORY_MAX_QUERY_CHARS,
					}),
					author: opt(
						oneOf(HISTORY_AUTHORS, {
							description: "Only entries by this author; tool means tool results.",
						}),
					),
					turn_after: opt(int({ description: "Only turns after this one.", minimum: 0 })),
					turn_before: opt(int({ description: "Only turns before this one.", minimum: 1 })),
					limit: opt(
						int({
							description: "How many matches to return.",
							minimum: 1,
							maximum: HISTORY_MAX_SEARCH_MATCHES,
						}),
					),
					cursor: opt(
						str({ description: "The cursor an earlier call with the same query returned." }),
					),
				}),
				replay: "safe",
				execute: async (args) => {
					const terms = historyTerms(args.query)
					if (terms === undefined) {
						return text(`${SEARCH_HISTORY_TOOL} needs a query with at least one word.`, true)
					}
					if (args.cursor !== undefined && !SEARCH_CURSOR.test(args.cursor)) {
						return text(`Pass a cursor exactly as ${SEARCH_HISTORY_TOOL} returned it.`, true)
					}
					try {
						const page = await history.search({
							terms,
							...(args.cursor === undefined ? {} : { beforeSeq: Number(args.cursor) }),
							...(args.author === undefined ? {} : { author: args.author }),
							...(args.turn_after === undefined ? {} : { turnAfter: args.turn_after }),
							...(args.turn_before === undefined ? {} : { turnBefore: args.turn_before }),
							...(args.limit === undefined ? {} : { limit: args.limit }),
						})
						return text(formatSearchPage(page))
					} catch (error) {
						return failed(SEARCH_HISTORY_TOOL, error)
					}
				},
			}),
			defineTool({
				name: READ_HISTORY_TOOL,
				description: `Read the user and agent messages and tool results of one turn of this session, in order, including turns no longer in your context. Returns up to ${HISTORY_READ_CHARS} characters and a cursor for the rest of a long turn, and names an entry that is too large or archived without its text; to read around a search match, pass its turn and the cursor "<event>:0".`,
				parameters: obj({
					turn: int({ description: "The turn's number.", minimum: 1 }),
					cursor: opt(str({ description: "The cursor an earlier call for this turn returned." })),
				}),
				replay: "safe",
				execute: async (args) => {
					const cursor = args.cursor === undefined ? undefined : READ_CURSOR.exec(args.cursor)
					if (cursor === null) {
						return text(`Pass a cursor exactly as ${READ_HISTORY_TOOL} returned it.`, true)
					}
					try {
						const page = await history.read({
							turn: args.turn,
							...(cursor === undefined
								? {}
								: { fromSeq: Number(cursor[1]), offset: Number(cursor[2]) }),
						})
						return text(formatTurnPage(page))
					} catch (error) {
						return failed(READ_HISTORY_TOOL, error)
					}
				},
			}),
			...(history.shared === undefined ? [] : sharedTools(history.shared)),
		],
	})
