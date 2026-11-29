import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonSession } from "@checkfu/sdk/client"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import { queryOptions } from "@tanstack/react-query"
import { checkfu } from "./api.ts"
import { emptyContext, resourceDraftsOf } from "./automation-context.ts"
import { createBodyOf, emptyDraft, localTimezone } from "./automation-draft.ts"
import type { AutomationDraft } from "./automation-draft.ts"
import { sessionTitle } from "./session-title.ts"

type Resource = JsonSession["resources"][number]
type Input = NonNullable<CreateAutomationBody["resources"]>[number]
type StartingEvents = CreateAutomationBody["initial_events"]

export interface SessionScheduleSeed {
	readonly sessionId: string
	readonly title: string
	readonly draft: AutomationDraft
	readonly startingEvents: StartingEvents
	readonly hasRepositories: boolean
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

export const scheduleSeed = (
	session: JsonSession,
	startingEvents: StartingEvents,
): SessionScheduleSeed => {
	const title = sessionTitle(session) ?? "Scheduled session"
	return {
		sessionId: session.id,
		title,
		startingEvents,
		hasRepositories: session.resources.some((resource) => resource.type === "github_repository"),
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
			},
		},
	}
}

export const sessionScheduleQuery = (id: string) =>
	queryOptions({
		queryKey: ["session-schedule", id],
		queryFn: async ({ signal }) => {
			const [session, events] = await Promise.all([
				checkfu.sessions.retrieve(id, signal),
				checkfu.sessions.startingEvents(id, signal),
			])
			return scheduleSeed(session, events)
		},
	})

export const scheduledBody = (
	draft: AutomationDraft,
	seed?: SessionScheduleSeed,
): CreateAutomationBody => {
	const body = createBodyOf(draft)
	return seed !== undefined && draft.message === seed.draft.message
		? { ...body, initial_events: seed.startingEvents }
		: body
}
