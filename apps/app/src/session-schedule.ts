import { sessionsEventsList } from "@checkfu/sdk/fetch"
import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonSession } from "@checkfu/sdk/client"
import { apiRequest, withSignal, checkfu } from "./api.ts"
import { resourceDraftsOf } from "./automation-context.ts"
import { localTimezone } from "./automation-firing-label.ts"
import { emptyDraft } from "./automation-form-draft.ts"
import type { AutomationDraft } from "./automation-form-draft.ts"
import { reusableResources, sessionResourceInput } from "./session-resource-input.ts"
import {
	hasSessionToolOverrides,
	sessionLabel,
	sessionModelId,
	sessionTitle,
} from "./session-summary.ts"

type StartingEvents = NonNullable<CreateAutomationBody["initial_events"]>
type ScheduleRuntime = {
	readonly model: string
	readonly customizedAgent?: boolean
}

export interface SessionScheduleSeed {
	readonly sessionId: string
	readonly title: string
	readonly draft: AutomationDraft
	readonly startingEvents: StartingEvents
	readonly omittedImages: boolean
	readonly runtime: ScheduleRuntime
	readonly hasRepositories: boolean
	readonly customizedTools: boolean
}

const scheduleSeed = async (
	session: JsonSession,
	{ startingEvents, omittedImages }: Pick<SessionScheduleSeed, "startingEvents" | "omittedImages">,
	signal?: AbortSignal,
): Promise<SessionScheduleSeed> => {
	const title = sessionLabel(session)
	const { agent, machine_credentials, resources } = session
	const draft = emptyDraft(localTimezone())
	const customizedTools = hasSessionToolOverrides(session.overrides)
	const bindings =
		customizedTools && session.mcp_server_credentials.length > 0
			? await (await import("./session-connection-copy.ts")).savedAgentBindings(session, signal)
			: session.mcp_server_credentials
	return {
		sessionId: session.id,
		title,
		startingEvents,
		omittedImages,
		runtime: {
			model: sessionModelId(session),
			customizedAgent:
				session.overrides?.effort !== undefined || session.overrides?.system !== undefined,
		},
		customizedTools,
		hasRepositories: resources.some((resource) => resource.type === "github_repository"),
		draft: {
			...draft,
			name: sessionTitle(session) ?? "Scheduled session",
			agentId: agent.id,
			agentPin: { id: agent.id, version: agent.version },
			environmentId: session.environment_id,
			message: startingEvents.flatMap(({ content }) => content.map(({ text }) => text)).join("\n"),
			context: {
				...draft.context,
				resources: resourceDraftsOf(reusableResources(resources).map(sessionResourceInput)),
				bindings,
				forMachine: machine_credentials.length > 0,
				machine: Object.fromEntries(
					machine_credentials.map(({ credential_id, env }) => [credential_id, env ?? ""]),
				),
			},
		},
	}
}

export const readStartingEvents = async (session_id: string, signal?: AbortSignal) => {
	let page: string | undefined
	const seen = new Set<string>()
	for (;;) {
		const result = await apiRequest(sessionsEventsList, {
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
			const content = task.content.filter((block) => block.type === "text")
			return {
				startingEvents: content.length ? [{ type: "user.message" as const, content }] : [],
				omittedImages: content.length !== task.content.length,
			}
		}
		if (result.next_page === null) {
			return { startingEvents: [], omittedImages: false }
		}
		if (seen.has(result.next_page)) {
			throw new Error("Could not load the session's first message: the history cursor repeated.")
		}
		seen.add(result.next_page)
		page = result.next_page
	}
}

export const loadSessionSchedule = async (id: string, signal?: AbortSignal) => {
	const [session, events] = await Promise.all([
		checkfu.sessions.retrieve(id, signal),
		readStartingEvents(id, signal),
	])
	return scheduleSeed(session, events, signal)
}
