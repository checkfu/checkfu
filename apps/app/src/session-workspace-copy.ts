import { apiRequest, checkfu, isSignedOut, withSignal } from "./api.ts"
import { emptyWorkspace } from "./effect-ui/WorkspaceData.ts"
import { savedAgentBindings } from "./session-connection-copy.ts"
import { resourceDraftsOf, sessionResourceInput } from "./session-resources.ts"
import { hasSessionToolOverrides, sessionTitle } from "./session-summary.ts"
import { editModelSpendLimit } from "./session-usage-format.ts"

export const readStartingEvents = async (session_id: string, signal?: AbortSignal) => {
	let page: string | undefined
	const seen = new Set<string>()
	for (;;) {
		const result = await apiRequest("sessions.events.list", {
			path: { session_id },
			query: {
				order: "asc",
				limit: 1,
				types: ["user.message"],
				...(page === undefined ? {} : { page }),
			},
			...withSignal(signal),
		})
		const task = result.data.find((event) => event.type === "user.message")
		if (task !== undefined) {
			return [
				{
					type: "user.message" as const,
					content: task.content.flatMap((block) => (block.type === "text" ? [block] : [])),
				},
			]
		}
		if (result.next_page === null) {
			return []
		}
		if (seen.has(result.next_page)) {
			throw new Error("Could not load the session's first message: the history cursor repeated.")
		}
		seen.add(result.next_page)
		page = result.next_page
	}
}

export async function readSourceMessage(id: string, signal: AbortSignal) {
	try {
		const [message] = await readStartingEvents(id, signal)
		return { _tag: "SourceMessageLoaded", message: message ?? null } as const
	} catch (error) {
		return { _tag: "SourceMessageFailed", signedOut: isSignedOut(error) } as const
	}
}

export async function loadSessionWorkspace(id: string, signal: AbortSignal) {
	const session = await checkfu.sessions.retrieve(id, signal)
	const runtime = session.runtime
	const bindings = await savedAgentBindings(session, signal)
	return {
		sessionId: session.id,
		title: sessionTitle(session) ?? "Source session",
		agent: { id: session.agent.id, version: session.agent.version },
		environment: session.environment_id,
		spendLimit: editModelSpendLimit(session.model_spend_limit_micro_usd),
		workspace: {
			...emptyWorkspace,
			resources: resourceDraftsOf(session.resources.map(sessionResourceInput)),
			explicit: Object.fromEntries(
				bindings.flatMap(({ mcp_server_name, credential_id, vault_id }) =>
					vault_id === undefined ? [] : [[mcp_server_name, { credential_id, vault_id }]],
				),
			),
		},
		repositoryAccess: session.resources.some(({ type }) => type === "github_repository"),
		credentialReview:
			session.machine_credentials.length > 0 ||
			bindings.some(({ vault_id }) => vault_id === undefined),
		customizedTools: hasSessionToolOverrides(session.overrides),
		customizedAgent:
			session.overrides?.model !== undefined ||
			session.overrides?.effort !== undefined ||
			session.overrides?.system !== undefined,
		switchedRuntime:
			runtime !== undefined &&
			(runtime.harness !== session.agent.harness || runtime.model.id !== session.agent.model.id),
	}
}
