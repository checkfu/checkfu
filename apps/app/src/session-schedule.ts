import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonSession } from "@checkfu/sdk/client"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import { checkfu } from "./api.ts"
import { resourceDraftsOf } from "./automation-context.ts"
import { emptyDraft, localTimezone } from "./automation-form-draft.ts"
import type { AutomationDraft } from "./automation-form-draft.ts"
import { sessionTitle } from "./session-title.ts"

type Resource = JsonSession["resources"][number]
type Input = NonNullable<CreateAutomationBody["resources"]>[number]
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

const relativeMount = (path: string, root: string) => {
	const prefix = root + "/"
	if (!path.startsWith(prefix)) {
		throw new Error("Invalid Session resource mount path.")
	}
	return path.slice(prefix.length)
}

const resourceInput = (resource: Resource): Input => {
	switch (resource.type) {
		case "github_repository":
			return {
				type: resource.type,
				url: resource.url,
				checkout: resource.checkout,
				access: resource.access,
				mount_path: resource.mount_path,
			}
		case "memory_store":
			return {
				type: resource.type,
				memory_store_id: resource.memory_store_id,
				access: resource.access,
				instructions: resource.instructions,
			}
		case "artifact":
			return {
				type: resource.type,
				artifact_id: resource.artifact_id,
				version: resource.version,
				mount_path: relativeMount(resource.mount_path, ARTIFACT_MOUNT_ROOT),
			}
		case "skill":
			return { type: resource.type, artifact_id: resource.artifact_id, version: resource.version }
		case "file":
			return {
				type: resource.type,
				file_id: resource.file_id,
				mount_path: relativeMount(resource.mount_path, FILE_MOUNT_ROOT),
			}
	}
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
				resources: resourceDraftsOf(resources.map(resourceInput)),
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
