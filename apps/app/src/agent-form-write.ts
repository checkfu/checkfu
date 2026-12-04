import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import { ApiError, errorMessage, isAcceptedReceipt, isSignedOut, newIdempotencyKey } from "./api.ts"
import { bodyOf, changesFrom, changesFromSource } from "./agent-draft-write.ts"
import { loadAgentSource } from "./agent-source.ts"
import {
	dashboardScopeChanged,
	readDashboardScope,
	scopedDashboardClient,
} from "./dashboard-write-scope.ts"
import type { Agent, Draft } from "./effect-ui/AgentData.ts"
import type { AgentReceiptCheck, AgentWriteResult } from "./pages/AgentForm.ts"
import { agentWritesFor } from "./resource-writes-api.ts"

export async function writeAgent(
	{
		base,
		draft,
		text,
		previous,
		scope: originalScope,
	}: {
		readonly base: typeof Agent.Type | null
		readonly draft: typeof Draft.Type
		readonly text: string | null
		readonly previous: { readonly body: string; readonly key: string } | null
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
			const agent = await agentWrites.create(input, key)
			return { _tag: "Saved", id: agent.id, version: 1 }
		}
		const changes =
			source === undefined ? changesFrom(base, draft) : changesFromSource(base, source)
		if (Object.keys(changes).length === 0) {
			return { _tag: "Saved", id: base.id, version: base.version }
		}
		await agentWrites.update(base.id, { version: base.version, ...changes })
		return { _tag: "Saved", id: base.id, version: base.version + 1 }
	} catch (error) {
		if (scope !== null && isAcceptedReceipt(error)) {
			return {
				_tag: "Accepted",
				receipt: { id: error.id, previous: base?.version ?? 0, scope },
				signedOut: isSignedOut(error.cause),
			}
		}
		const scopeChanged = dashboardScopeChanged(error)
		const status = error instanceof ApiError ? error.status : 0
		return {
			_tag: "Failed",
			error: errorMessage(error),
			stale: !scopeChanged && status === 409,
			signedOut: isSignedOut(error),
			scope,
			scopeChanged,
			submission: status === 0 || status >= 500 ? submission : previous,
		}
	}
}

export async function checkAgentReceipt(
	{
		id,
		previous,
		scope,
	}: { readonly id: string; readonly previous: number; readonly scope: string },
	signal: AbortSignal,
): Promise<AgentReceiptCheck> {
	try {
		const saved = await scopedDashboardClient(scope)("agents.retrieve", {
			path: { agent_id: id },
			signal,
		})
		return {
			_tag: "Checked",
			version: saved.version > previous ? previous + 1 : null,
			error: null,
			signedOut: false,
		}
	} catch (error) {
		return {
			_tag: "Checked",
			version: null,
			error: dashboardScopeChanged(error) ? errorMessage(error) : null,
			signedOut: isSignedOut(error),
		}
	}
}
