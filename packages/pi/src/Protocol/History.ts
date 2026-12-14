export const SEARCH_HISTORY_TOOL = "search_history"
export const READ_HISTORY_TOOL = "read_history"

/** Events one history call looks at, of any type. */
export const HISTORY_SCAN_EVENTS = 500
export const HISTORY_SEARCH_MATCHES = 10
export const HISTORY_SNIPPET_CHARS = 240
export const HISTORY_SNIPPET_LEAD_CHARS = 80
export const HISTORY_READ_CHARS = 10_000
export const HISTORY_MAX_TERMS = 8
export const HISTORY_MAX_QUERY_CHARS = 200

export type HistoryAuthor = "user" | "agent"

export interface HistorySearchInput {
	/** Lowercased; a message matches when it contains every term. */
	readonly terms: ReadonlyArray<string>
	readonly beforeSeq?: number
}

export interface HistoryMatch {
	readonly seq: number
	readonly turn: number
	readonly author: HistoryAuthor
	readonly snippet: string
	readonly cutBefore: boolean
	readonly cutAfter: boolean
}

export interface HistorySearchPage {
	readonly matches: ReadonlyArray<HistoryMatch>
	/** Messages in the searched range too large to search. */
	readonly unavailable: number
	readonly nextBeforeSeq: number | null
}

export interface HistoryReadInput {
	readonly turn: number
	readonly fromSeq?: number
	/** Characters of the message at `fromSeq` already read. */
	readonly offset?: number
}

export interface HistoryMessage {
	readonly seq: number
	readonly author: HistoryAuthor
	/** Null when the message is too large to read here. */
	readonly text: string | null
	readonly offset: number
}

export interface HistoryTurnPage {
	readonly turn: number
	readonly messages: ReadonlyArray<HistoryMessage>
	readonly next: { readonly seq: number; readonly offset: number } | null
}

/** One session's event log, read by the history tools. */
export interface PiHistory {
	readonly search: (input: HistorySearchInput) => Promise<HistorySearchPage>
	readonly read: (input: HistoryReadInput) => Promise<HistoryTurnPage>
}
