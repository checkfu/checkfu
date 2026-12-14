import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import type { Extension, ToolExecutionResult } from "@earendil-works/pi-durable"
import { int, obj, opt, str } from "@earendil-works/pi-schema"
import {
	HISTORY_MAX_QUERY_CHARS,
	HISTORY_MAX_TERMS,
	HISTORY_READ_CHARS,
	HISTORY_SEARCH_MATCHES,
	READ_HISTORY_TOOL,
	SEARCH_HISTORY_TOOL,
} from "../Protocol/History.ts"
import type { HistorySearchPage, HistoryTurnPage, PiHistory } from "../Protocol/History.ts"

/** Name of the Pi extension that adds the history tools. */
export const HISTORY_EXTENSION = "checkfu.history"

const SEARCH_CURSOR = /^[1-9][0-9]{0,15}$/u
const READ_CURSOR = /^([1-9][0-9]{0,15}):([0-9]{1,15})$/u

const text = (value: string, isError = false): ToolExecutionResult => ({
	output: [{ type: "text", text: value }],
	isError,
})

/** The query's lowercased terms, or undefined when it has none. */
export const historyTerms = (query: string): ReadonlyArray<string> | undefined => {
	const terms = query
		.toLowerCase()
		.split(/\s+/u)
		.filter((term) => term.length > 0)
	return terms.length === 0 ? undefined : terms.slice(0, HISTORY_MAX_TERMS)
}

/** Renders a page of history search matches as the tool result text. */
export const formatSearchPage = (page: HistorySearchPage): string => {
	const lines = page.matches.map(
		(match) =>
			`[turn ${match.turn}, event ${match.seq}, ${match.author}] ${match.cutBefore ? "…" : ""}${match.snippet.replaceAll(/\s+/gu, " ")}${match.cutAfter ? "…" : ""}`,
	)
	if (lines.length === 0) {
		lines.push("No matches in this part of the session's history.")
	}
	if (page.unavailable > 0) {
		lines.push(
			`${page.unavailable} message(s) here are too large to search; read their turns with ${READ_HISTORY_TOOL}.`,
		)
	}
	lines.push(
		page.nextBeforeSeq === null
			? "The whole history has been searched."
			: `Earlier history is not searched yet: call ${SEARCH_HISTORY_TOOL} with the same query and cursor "${page.nextBeforeSeq}".`,
	)
	return lines.join("\n")
}

/** Renders a page of one turn's messages as the tool result text. */
export const formatTurnPage = (page: HistoryTurnPage): string => {
	const parts = page.messages.map((message) => {
		const heading = `[turn ${page.turn}, event ${message.seq}, ${message.author}${message.offset > 0 ? `, from character ${message.offset}` : ""}]`
		return message.text === null
			? `${heading}\n(This message is too large to read here.)`
			: `${heading}\n${message.text}`
	})
	if (parts.length === 0) {
		parts.push(`No user or agent messages in this part of turn ${page.turn}.`)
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

/** `search_history` and `read_history` over one session's event log. */
export const historyExtension = (history: PiHistory): Extension =>
	defineExtension({
		name: HISTORY_EXTENSION,
		tools: [
			defineTool({
				name: SEARCH_HISTORY_TOOL,
				description: `Search this session's earlier user and agent messages, including ones no longer in your context. A message matches when it contains every word of the query, ignoring case. Returns up to ${HISTORY_SEARCH_MATCHES} matches, newest first, each with its turn, event number, author and a short excerpt; read a whole turn with ${READ_HISTORY_TOOL}. Each call searches part of a long history and returns a cursor for the rest.`,
				parameters: obj({
					query: str({
						description: "Words to find.",
						minLength: 1,
						maxLength: HISTORY_MAX_QUERY_CHARS,
					}),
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
						})
						return text(formatSearchPage(page))
					} catch (error) {
						return failed(SEARCH_HISTORY_TOOL, error)
					}
				},
			}),
			defineTool({
				name: READ_HISTORY_TOOL,
				description: `Read the user and agent messages of one turn of this session, in order, including turns no longer in your context. Returns up to ${HISTORY_READ_CHARS} characters and a cursor for the rest of a long turn.`,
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
		],
	})
