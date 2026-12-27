import { checkfu, isSignedOut } from "./api.ts"
import { resourceDraftsOf } from "./automation-context.ts"
import { emptyWorkspace } from "./effect-ui/WorkspaceData.ts"
import { savedAgentBindings } from "./session-connection-copy.ts"
import { reusableResources, sessionResourceInput } from "./session-resource-input.ts"
import { hasSessionToolOverrides, sessionLabel } from "./session-summary.ts"
import { editModelSpendLimit } from "./session-usage-format.ts"

export async function readSourceMessage(id: string, signal: AbortSignal) {
	try {
		const { readStartingEvents } = await import("./session-schedule.ts")
		const { startingEvents, omittedImages } = await readStartingEvents(id, signal)
		return {
			_tag: "SourceMessageLoaded",
			message: startingEvents[0] ?? null,
			omittedImages,
		} as const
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
		title: sessionLabel(session),
		agent: { id: session.agent.id, version: session.agent.version },
		environment: session.environment_id,
		spendLimit: editModelSpendLimit(session.model_spend_limit_micro_usd),
		workspace: {
			...emptyWorkspace,
			resources: resourceDraftsOf(reusableResources(session.resources).map(sessionResourceInput)),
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
		switchedRuntime: runtime !== undefined && runtime.model.id !== session.agent.model.id,
	}
}
