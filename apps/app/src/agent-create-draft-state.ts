import type { AgentCreateDraft, AgentCreateSubmission } from "./pages/AgentForm.ts"

interface DraftEntry {
	readonly scope: string
	readonly ticket: number
	draft: AgentCreateDraft | null
	submission: AgentCreateSubmission | null
}

interface AgentCreateDraftState {
	current: DraftEntry | undefined
}

export const agentCreateDraftState: AgentCreateDraftState = { current: undefined }

export function clearAgentCreateDraftOnSignOut() {
	agentCreateDraftState.current = undefined
}
