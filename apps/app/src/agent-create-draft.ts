import type { AgentCreateDraft, AgentCreateSubmission } from "./pages/AgentForm.ts"

interface DraftEntry {
	readonly scope: string
	readonly ticket: number
	draft: AgentCreateDraft | null
	submission: AgentCreateSubmission | null
}

let current: DraftEntry | undefined
let nextTicket = 0

// The module belongs to the browser document. A verified owner scope is required
// before a route can recover any earlier draft or pending create request.
export function openAgentCreateDraft(scope: string) {
	const previous = current?.scope === scope ? current : undefined
	current = {
		scope,
		ticket: ++nextTicket,
		draft: previous?.draft ?? null,
		submission: previous?.submission ?? null,
	}
	return { ticket: current.ticket, draft: current.draft, submission: current.submission }
}

export function rememberAgentCreateDraft(ticket: number, draft: AgentCreateDraft | null) {
	if (current?.ticket === ticket) {
		current.draft = draft
	}
}

export function rememberAgentCreateAttempt(
	ticket: number,
	draft: AgentCreateDraft,
	submission: AgentCreateSubmission,
) {
	if (current?.ticket === ticket) {
		current.draft = draft
		current.submission = submission
	}
}

export function settleAgentCreateAttempt(ticket: number, submission: AgentCreateSubmission | null) {
	if (current?.ticket === ticket) {
		current.submission = submission
	}
}

export function discardAgentCreateDraft(ticket: number) {
	if (current?.ticket === ticket) {
		current.draft = null
		current.submission = null
	}
}

export function hasUnsavedAgentCreateDraft() {
	return current !== undefined && (current.draft !== null || current.submission !== null)
}

export function clearAgentCreateDraftOnSignOut() {
	current = undefined
}
