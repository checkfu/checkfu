import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import { ApiError, errorMessage, isSignedOut, newIdempotencyKey } from "./api.ts"
import {
	discardAgentCreateDraft,
	rememberAgentCreateAttempt,
	settleAgentCreateAttempt,
} from "./agent-create-draft.ts"
import { bodyOf, changesFrom, changesFromSource } from "./agent-draft-write.ts"
import { loadAgentSource } from "./agent-source.ts"
import {
	dashboardScopeChanged,
	readDashboardScope,
	scopedDashboardClient,
} from "./dashboard-write-scope.ts"
import type { Agent, Draft } from "./effect-ui/AgentData.ts"
import type { AgentCreateDraft, AgentSaveAction, AgentWriteResult } from "./pages/AgentForm.ts"
import { agentWritesFor } from "./resource-writes-api.ts"

export async function writeAgent(
	{
		base,
		action,
		draft,
		text,
		previous,
		retain,
		scope: originalScope,
	}: {
		readonly action: AgentSaveAction
		readonly base: typeof Agent.Type | null
		readonly draft: typeof Draft.Type
		readonly text: string | null
		readonly previous: { readonly body: string; readonly key: string } | null
		readonly retain: { readonly ticket: number; readonly snapshot: AgentCreateDraft } | null
		readonly scope: string | null
	},
	signal: AbortSignal,
): Promise<AgentWriteResult> {
	let submission = previous
	let scope = originalScope
	try {
		const source = text === null ? undefined : (await loadAgentSource()).parseAgentDefinition(text)
		scope ??= await readDashboardScope(signal)
		const agentWrites = agentWritesFor(scopedDashboardClient(scope))
		if (base === null) {
			const input = normalizeAgentCreateBody(source ?? bodyOf(draft))
			const body = JSON.stringify(input)
			const key = submission?.body === body ? submission.key : newIdempotencyKey()
			submission = { body, key }
			if (retain !== null) {
				rememberAgentCreateAttempt(retain.ticket, retain.snapshot, submission)
			}
			const agent = await agentWrites.create(input, key)
			if (retain !== null) {
				discardAgentCreateDraft(retain.ticket)
			}
			return { _tag: "Saved", id: agent.id, version: agent.version, committed: agent }
		}
		if (action === "publish") {
			const agent = await agentWrites.publish(base.id, base.version)
			return { _tag: "Saved", id: agent.id, version: agent.version, committed: agent }
		}
		const changes =
			source === undefined ? changesFrom(base, draft) : changesFromSource(base, source)
		if (Object.keys(changes).length === 0) {
			if (action === "draft") {
				throw new Error("Change a field before saving a draft.")
			}
			return { _tag: "Saved", id: base.id, version: base.version }
		}
		const agent = await agentWrites.update(base.id, {
			version: base.version,
			...changes,
			...(action === "draft" ? { target: "draft" } : {}),
		})
		return { _tag: "Saved", id: agent.id, version: agent.version, committed: agent }
	} catch (error) {
		const scopeChanged = dashboardScopeChanged(error)
		const status = error instanceof ApiError ? error.status : 0
		const retainedSubmission = status === 0 || status >= 500 ? submission : previous
		if (retain !== null) {
			settleAgentCreateAttempt(retain.ticket, retainedSubmission)
		}
		return {
			_tag: "Failed",
			error: errorMessage(error),
			stale: !scopeChanged && status === 409,
			signedOut: isSignedOut(error),
			scope,
			scopeChanged,
			submission: retainedSubmission,
		}
	}
}
