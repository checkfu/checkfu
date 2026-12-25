import type { AgentCreateDraft, AgentCreateSubmission } from "./pages/AgentForm.ts"
import { agentCreateDraftState } from "./agent-create-draft-state.ts"

let nextTicket = 0

const askBeforeUnload = (event: BeforeUnloadEvent) => {
	if (location.pathname === "/agents/new" && hasUnsavedAgentCreateDraft()) {
		event.preventDefault()
	}
}

// The module belongs to the browser document. A verified owner scope is required
// before a route can recover any earlier draft or pending create request.
export function openAgentCreateDraft(scope: string) {
	const current = agentCreateDraftState.current
	const previous = current?.scope === scope ? current : undefined
	const next = {
		scope,
		ticket: ++nextTicket,
		draft: previous?.draft ?? null,
		submission: previous?.submission ?? null,
	}
	agentCreateDraftState.current = next
	window.addEventListener("beforeunload", askBeforeUnload)
	return { ticket: next.ticket, draft: next.draft, submission: next.submission }
}

export function rememberAgentCreateDraft(ticket: number, draft: AgentCreateDraft | null) {
	const current = agentCreateDraftState.current
	if (current?.ticket === ticket) {
		current.draft = draft
	}
}

export function rememberAgentCreateAttempt(
	ticket: number,
	draft: AgentCreateDraft,
	submission: AgentCreateSubmission,
) {
	const current = agentCreateDraftState.current
	if (current?.ticket === ticket) {
		current.draft = draft
		current.submission = submission
	}
}

export function settleAgentCreateAttempt(ticket: number, submission: AgentCreateSubmission | null) {
	const current = agentCreateDraftState.current
	if (current?.ticket === ticket) {
		current.submission = submission
	}
}

export function discardAgentCreateDraft(ticket: number) {
	const current = agentCreateDraftState.current
	if (current?.ticket === ticket) {
		current.draft = null
		current.submission = null
	}
}

export function hasUnsavedAgentCreateDraft() {
	const current = agentCreateDraftState.current
	return current !== undefined && (current.draft !== null || current.submission !== null)
}
