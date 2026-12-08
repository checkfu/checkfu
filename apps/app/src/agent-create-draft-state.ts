import type { AgentCreateDraft, AgentCreateSubmission } from "./pages/AgentForm.ts"

interface DraftEntry {
	readonly scope: string
	readonly ticket: number
	draft: AgentCreateDraft | null
	submission: AgentCreateSubmission | null
}

export const agentCreateDraftState: { current: DraftEntry | undefined } = { current: undefined }
export function clearAgentCreateDraftOnSignOut() {
	agentCreateDraftState.current = undefined
}
