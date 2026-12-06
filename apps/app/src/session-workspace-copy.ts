import { checkfu, isSignedOut } from "./api.ts"
import { resourceDraftsOf } from "./automation-context.ts"
import { emptyWorkspace } from "./effect-ui/WorkspaceData.ts"
import { sessionResourceInput } from "./session-resources.ts"
import { sessionTitle } from "./session-summary.ts"
import { editModelSpendLimit } from "./session-usage-format.ts"

export async function readSourceMessage(id: string, signal: AbortSignal) {
	try {
		const { readStartingEvents } = await import("./session-schedule.ts")
		const [message] = await readStartingEvents(id, signal)
		return { _tag: "SourceMessageLoaded", message: message ?? null } as const
	} catch (error) {
		return { _tag: "SourceMessageFailed", signedOut: isSignedOut(error) } as const
	}
}

export async function loadSessionWorkspace(id: string, signal: AbortSignal) {
	const session = await checkfu.sessions.retrieve(id, signal)
	const runtime = session.runtime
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
				session.mcp_server_credentials.flatMap(({ mcp_server_name, credential_id, vault_id }) =>
					vault_id === undefined ? [] : [[mcp_server_name, { credential_id, vault_id }]],
				),
			),
		},
		repositoryAccess: session.resources.some(({ type }) => type === "github_repository"),
		credentialReview:
			session.machine_credentials.length > 0 ||
			session.mcp_server_credentials.some(({ vault_id }) => vault_id === undefined),
		customizedAgent: Object.keys(session.overrides ?? {}).length > 0,
		switchedRuntime:
			runtime !== undefined &&
			(runtime.harness !== session.agent.harness || runtime.model.id !== session.agent.model.id),
	}
}
