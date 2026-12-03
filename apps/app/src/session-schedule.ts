import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonSession } from "@checkfu/sdk/client"
import { checkfu } from "./api.ts"
import { resourceDraftsOf } from "./automation-context.ts"
import { emptyDraft, localTimezone } from "./automation-form-draft.ts"
import type { AutomationDraft } from "./automation-form-draft.ts"
import { sessionResourceInput } from "./session-resources.ts"
import { sessionTitle } from "./session-title.ts"

type StartingEvents = CreateAutomationBody["initial_events"]
type ScheduleRuntime = { readonly harness: string; readonly model: string }

export interface SessionScheduleSeed {
	readonly sessionId: string
	readonly title: string
	readonly draft: AutomationDraft
	readonly startingEvents: StartingEvents
	readonly runtime: ScheduleRuntime
	readonly hasRepositories: boolean
}

const scheduleSeed = (
	session: JsonSession,
	startingEvents: StartingEvents,
): SessionScheduleSeed => {
	const title = sessionTitle(session) ?? "Scheduled session"
	const { agent, machine_credentials, resources } = session
	const runtime = session.runtime ?? agent
	const draft = emptyDraft(localTimezone())
	return {
		sessionId: session.id,
		title,
		startingEvents,
		runtime: { harness: runtime.harness, model: runtime.model.id },
		hasRepositories: resources.some((resource) => resource.type === "github_repository"),
		draft: {
			...draft,
			name: title,
			agentId: agent.id,
			agentPin: { id: agent.id, version: agent.version },
			environmentId: session.environment_id,
			message: startingEvents.flatMap(({ content }) => content.map(({ text }) => text)).join("\n"),
			context: {
				...draft.context,
				resources: resourceDraftsOf(resources.map(sessionResourceInput)),
				bindings: session.mcp_server_credentials,
				forMachine: machine_credentials.length > 0,
				machine: Object.fromEntries(
					machine_credentials.map(({ credential_id, env }) => [credential_id, env ?? ""]),
				),
			},
		},
	}
}

export const loadSessionSchedule = async (id: string, signal?: AbortSignal) => {
	const [session, events] = await Promise.all([
		checkfu.sessions.retrieve(id, signal),
		checkfu.sessions.startingEvents(id, signal),
	])
	return scheduleSeed(session, events)
}
