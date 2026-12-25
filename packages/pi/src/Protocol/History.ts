export const SEARCH_HISTORY_TOOL = "search_history"
export const READ_HISTORY_TOOL = "read_history"

/** Events one history call looks at, of any type. */
export const HISTORY_SCAN_EVENTS = 500
export const HISTORY_SEARCH_MATCHES = 10
/** The most matches one search may ask for. */
export const HISTORY_MAX_SEARCH_MATCHES = 30
export const HISTORY_SNIPPET_CHARS = 240
export const HISTORY_SNIPPET_LEAD_CHARS = 80
export const HISTORY_READ_CHARS = 10_000
export const HISTORY_MAX_TERMS = 8
export const HISTORY_MAX_QUERY_CHARS = 200

/** Who wrote a history entry: the user, the agent, or a tool's result. */
export type HistoryAuthor = "user" | "agent" | "tool"

/** The authors a history search can be limited to, in the order tools list them. */
export const HISTORY_AUTHORS: ReadonlyArray<HistoryAuthor> = ["user", "agent", "tool"]

export interface HistorySearchInput {
	/** Lowercased; an entry matches when it holds every term or a word of the same stem. */
	readonly terms: ReadonlyArray<string>
	readonly beforeSeq?: number
	readonly author?: HistoryAuthor
	/** Only turns after this one. */
	readonly turnAfter?: number
	/** Only turns before this one. */
	readonly turnBefore?: number
	/** At most this many matches, `HISTORY_SEARCH_MATCHES` by default. */
	readonly limit?: number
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
	/** Messages and tool results in the searched range that are too large to search, or archived with an old turn. */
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
	/** Null when the entry is too large to read here, or archived with its turn. */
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
	readonly shared?: (
		request: { readonly query: string } | { readonly session: string; readonly seq: number },
	) => Promise<string | null>
	readonly search: (input: HistorySearchInput) => Promise<HistorySearchPage>
	readonly read: (input: HistoryReadInput) => Promise<HistoryTurnPage>
}
