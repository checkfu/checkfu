import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonSession } from "@checkfu/sdk/client"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import { checkfu } from "./api.ts"
import { emptyContext, resourceDraftsOf } from "./automation-context.ts"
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
	readonly hasMachineCredentials: boolean
}

const relativeMount = (path: string, root: string) => {
	const prefix = root + "/"
	if (!path.startsWith(prefix)) {
		throw new Error("The session returned an invalid resource mount path.")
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
	const runtime = session.runtime ?? session.agent
	return {
		sessionId: session.id,
		title,
		startingEvents,
		runtime: { harness: runtime.harness, model: runtime.model.id },
		hasRepositories: session.resources.some((resource) => resource.type === "github_repository"),
		hasMachineCredentials: session.machine_credentials.length > 0,
		draft: {
			...emptyDraft(localTimezone()),
			name: title,
			agentId: session.agent.id,
			agentPin: { id: session.agent.id, version: session.agent.version },
			environmentId: session.environment_id,
			message: startingEvents
				.flatMap((event) => event.content)
				.map((block) => block.text)
				.join("\n"),
			context: {
				...emptyContext(),
				resources: resourceDraftsOf(session.resources.map(resourceInput)),
				bindings: session.mcp_server_credentials,
				forMachine: session.machine_credentials.length > 0,
				machine: Object.fromEntries(
					session.machine_credentials.map(({ credential_id, env }) => [credential_id, env ?? ""]),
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
