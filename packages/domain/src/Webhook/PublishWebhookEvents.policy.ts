import * as Domain from "@alchemy.run/domain"
import type * as Policy from "@alchemy.run/domain/Policy"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import { Agent } from "../Agent/Agent.aggregate.ts"
import { AgentId } from "../Agent/Agent.id.ts"
import { AgentArchived } from "../Agent/ArchiveAgent.command.ts"
import { AgentCreated } from "../Agent/CreateAgent.command.ts"
import { AgentUpdated } from "../Agent/UpdateAgent.command.ts"
import { ArtifactVersionAdded } from "../Artifact/AddArtifactVersion.command.ts"
import { Artifact } from "../Artifact/Artifact.aggregate.ts"
import { ArtifactId } from "../Artifact/Artifact.id.ts"
import { ArtifactCreated } from "../Artifact/CreateArtifact.command.ts"
import { ArtifactDeleted } from "../Artifact/DeleteArtifact.command.ts"
import { ArtifactPublished } from "../Artifact/PublishArtifact.command.ts"
import { ArtifactUnpublished } from "../Artifact/UnpublishArtifact.command.ts"
import { AutomationArchived } from "../Automation/ArchiveAutomation.command.ts"
import { Automation } from "../Automation/Automation.aggregate.ts"
import { AutomationRunControl } from "../Automation/AutomationRunControl.aggregate.ts"
import { AutomationRunWaitOpened } from "../Automation/AutomationRunWait.command.ts"
import { AutomationId, automationRunId } from "../Automation/Automation.id.ts"
import { AutomationCreated } from "../Automation/CreateAutomation.command.ts"
import { makePlatformAutomationDispatch } from "../Automation/DispatchPlatformAutomations.ts"
import { AutomationPaused } from "../Automation/PauseAutomation.command.ts"
import { AutomationRunFailed } from "../Automation/RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "../Automation/RecordAutomationRunStarted.command.ts"
import {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "../Automation/RouteAutomationRun.command.ts"
import { AutomationFired } from "../Automation/RunAutomation.command.ts"
import { AutomationUnpaused } from "../Automation/ResumeAutomation.command.ts"
import { AutomationUpdated } from "../Automation/UpdateAutomation.command.ts"
import { EnvironmentArchived } from "../Environment/ArchiveEnvironment.command.ts"
import { EnvironmentCreated } from "../Environment/CreateEnvironment.command.ts"
import { EnvironmentDeleted } from "../Environment/DeleteEnvironment.command.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import { EnvironmentId } from "../Environment/Environment.id.ts"
import { EnvironmentUpdated } from "../Environment/UpdateEnvironment.command.ts"
import { File } from "../File/File.aggregate.ts"
import { FileId } from "../File/File.id.ts"
import { FileCreated } from "../File/CreateFile.command.ts"
import { FileDeleted } from "../File/DeleteFile.command.ts"
import { ListingStore } from "../Listing/ListingStore.ts"
import { MemoryStoreArchived } from "../Memory/ArchiveMemoryStore.command.ts"
import { MemoryStoreCreated } from "../Memory/CreateMemoryStore.command.ts"
import { MemoryStoreDeleted } from "../Memory/DeleteMemoryStore.command.ts"
import { MemoryStore } from "../Memory/MemoryStore.aggregate.ts"
import { MemoryStoreId } from "../Memory/MemoryStore.id.ts"
import { SessionOutputsSaved } from "../Outputs/RecordSessionOutputs.command.ts"
import { SessionOutputs } from "../Outputs/SessionOutputs.aggregate.ts"
import { SessionOutputsSkipped } from "../Outputs/SkipSessionOutputs.command.ts"
import { SessionStatusTerminated } from "../Session/ArchiveSession.command.ts"
import { SessionStatusIdle } from "../Session/CommitModelReply.command.ts"
import { SessionStatusRunning } from "../Session/SendUserMessage.command.ts"
import { Session, sessionWasAdmitted } from "../Session/Session.aggregate.ts"
import { SessionId } from "../Session/Session.id.ts"
import { WebhookEvents } from "./WebhookEvents.external.ts"
import type { WebhookPublicationEventType, WebhookResourceType } from "./WebhookEvents.external.ts"

export class PublishWebhookEvents extends Domain.Policy(
	"PublishWebhookEvents",
	{
		from: [
			Agent,
			Environment,
			Session,
			SessionOutputs,
			Automation,
			AutomationRunControl,
			Artifact,
			MemoryStore,
			File,
		],
		on: [
			AgentCreated,
			AgentUpdated,
			AgentArchived,
			EnvironmentCreated,
			EnvironmentUpdated,
			EnvironmentArchived,
			EnvironmentDeleted,
			SessionStatusRunning,
			SessionStatusIdle,
			SessionStatusTerminated,
			SessionOutputsSaved,
			SessionOutputsSkipped,
			AutomationCreated,
			AutomationUpdated,
			AutomationPaused,
			AutomationUnpaused,
			AutomationArchived,
			AutomationFired,
			AutomationRunStarted,
			AutomationRunFailed,
			AutomationRunSkipped,
			AutomationRunCompleted,
			AutomationRunCancelled,
			AutomationRunWaitOpened,
			ArtifactCreated,
			ArtifactVersionAdded,
			ArtifactPublished,
			ArtifactUnpublished,
			ArtifactDeleted,
			MemoryStoreCreated,
			MemoryStoreArchived,
			MemoryStoreDeleted,
			FileCreated,
			FileDeleted,
		],
	},
	{
		description:
			"Forwards committed resource lifecycle events to registered outbound webhook listeners.",
	},
) {}

interface WebhookNotification {
	readonly event_type: WebhookPublicationEventType
	readonly resource_type: WebhookResourceType
	readonly resource_id: string
	readonly automation_id?: string
	readonly stream?: string
}

type PolicyEvent = Policy.TriggerOf<typeof PublishWebhookEvents>["event"]
type AutomationRunEvent = Extract<PolicyEvent, { readonly run: number; readonly trigger: string }>
type RunWaitEvent = Extract<PolicyEvent, { readonly _tag: "automation_run.wait_opened" }>

export const notificationOf = ({
	source,
	event,
}: {
	readonly source: { readonly id: string }
	readonly event:
		| Pick<Exclude<PolicyEvent, AutomationRunEvent | RunWaitEvent>, "_tag">
		| Pick<AutomationRunEvent, "_tag" | "trigger" | "run">
		| Pick<RunWaitEvent, "_tag" | "automation_id">
}): WebhookNotification | undefined => {
	switch (event._tag) {
		case "agent.created":
		case "agent.updated":
		case "agent.archived":
			return { event_type: event._tag, resource_type: "agent", resource_id: source.id }
		case "environment.created":
		case "environment.updated":
		case "environment.archived":
		case "environment.deleted":
			return { event_type: event._tag, resource_type: "environment", resource_id: source.id }
		case "session.status_running":
			return {
				event_type: "session.status_run_started",
				resource_type: "session",
				resource_id: source.id,
			}
		case "session.status_idle":
			return {
				event_type: "session.status_idled",
				resource_type: "session",
				resource_id: source.id,
			}
		case "session.status_terminated":
			return { event_type: event._tag, resource_type: "session", resource_id: source.id }
		case "session_outputs.saved":
		case "session_outputs.skipped":
			return {
				event_type: "session.outputs_recorded",
				resource_type: "session",
				resource_id: source.id,
				stream: "session_outputs",
			}
		case "automation.created":
		case "automation.updated":
		case "automation.archived":
		case "automation.paused":
		case "automation.unpaused":
			return { event_type: event._tag, resource_type: "automation", resource_id: source.id }
		case "automation.fired":
		case "automation.run_started":
		case "automation.run_failed":
		case "automation.run_skipped":
		case "automation.run_completed":
		case "automation.run_cancelled":
			return {
				event_type:
					event._tag === "automation.fired"
						? "automation_run.started"
						: event._tag === "automation.run_started" || event._tag === "automation.run_completed"
							? "automation_run.succeeded"
							: event._tag === "automation.run_skipped"
								? "automation_run.skipped"
								: event._tag === "automation.run_cancelled"
									? "automation_run.cancelled"
									: "automation_run.failed",
				resource_type: "automation_run",
				resource_id: automationRunId(source.id, event.run),
				automation_id: source.id,
			}
		case "automation_run.wait_opened":
			return {
				event_type: "automation_run.waiting",
				resource_type: "automation_run",
				resource_id: source.id,
				automation_id: event.automation_id,
			}
		case "memory_store.created":
		case "memory_store.archived":
		case "memory_store.deleted":
			return { event_type: event._tag, resource_type: "memory_store", resource_id: source.id }
		case "artifact.created":
		case "artifact.version_added":
		case "artifact.published":
		case "artifact.unpublished":
		case "artifact.deleted":
			return { event_type: event._tag, resource_type: "artifact", resource_id: source.id }
		case "file.created":
		case "file.deleted":
			return { event_type: event._tag, resource_type: "file", resource_id: source.id }
	}
}

const nonEmptyWorkspaceId = (value: string): WorkspaceId =>
	value === "" ? DEFAULT_WORKSPACE_ID : WorkspaceId.make(value)

export const PublishWebhookEventsLive = PublishWebhookEvents.toLayer(
	Effect.gen(function* () {
		const events = yield* WebhookEvents
		const agents = yield* Agent
		const environments = yield* Environment
		const sessions = yield* Session
		const automations = yield* Automation
		const artifacts = yield* Artifact
		const files = yield* File
		const memoryStores = yield* MemoryStore
		const listing = Option.getOrUndefined(yield* Effect.serviceOption(ListingStore))
		const dispatch =
			listing === undefined ? undefined : yield* makePlatformAutomationDispatch(listing)

		const workspaceOf = Effect.fnUntraced(function* (
			trigger: Policy.TriggerOf<typeof PublishWebhookEvents>,
			notification: WebhookNotification,
		) {
			if ("workspace_id" in trigger.event && typeof trigger.event.workspace_id === "string") {
				return nonEmptyWorkspaceId(trigger.event.workspace_id)
			}
			switch (notification.resource_type) {
				case "agent":
					return nonEmptyWorkspaceId(
						(yield* agents.get(AgentId.make(notification.resource_id))).workspace_id,
					)
				case "environment":
					return nonEmptyWorkspaceId(
						(yield* environments.get(EnvironmentId.make(notification.resource_id))).workspace_id,
					)
				case "session": {
					const state = yield* sessions.get(SessionId.make(notification.resource_id))
					return sessionWasAdmitted(state) ? state.workspace_id : DEFAULT_WORKSPACE_ID
				}
				case "automation":
					return nonEmptyWorkspaceId(
						(yield* automations.get(AutomationId.make(notification.resource_id))).workspace_id,
					)
				case "automation_run":
					return notification.automation_id === undefined
						? DEFAULT_WORKSPACE_ID
						: nonEmptyWorkspaceId(
								(yield* automations.get(AutomationId.make(notification.automation_id)))
									.workspace_id,
							)
				case "artifact":
					return nonEmptyWorkspaceId(
						(yield* artifacts.get(ArtifactId.make(notification.resource_id))).workspace_id,
					)
				case "file":
					return nonEmptyWorkspaceId(
						(yield* files.get(FileId.make(notification.resource_id))).workspace_id,
					)
				case "memory_store":
					return nonEmptyWorkspaceId(
						(yield* memoryStores.get(MemoryStoreId.make(notification.resource_id))).workspace_id,
					)
				default:
					return DEFAULT_WORKSPACE_ID
			}
		})

		return Effect.fn(function* (trigger) {
			if (
				(trigger.event._tag === "file.created" || trigger.event._tag === "file.deleted") &&
				trigger.event.internal
			) {
				return
			}
			const notification = notificationOf(trigger)
			if (notification === undefined) {
				return
			}
			const workspace_id = yield* workspaceOf(trigger, notification)
			const { stream = notification.resource_type, ...details } = notification
			const publication = {
				event_id: `evt_${stream}_${trigger.source.id}_${trigger.envelope.seq}`,
				workspace_id,
				...details,
				occurred_at: DateTime.toEpochMillis(trigger.envelope.at),
			}
			yield* events.publish(publication)
			if (dispatch !== undefined) {
				const { event } = trigger
				const originSessionId =
					event._tag === "file.created" ||
					event._tag === "artifact.created" ||
					event._tag === "artifact.version_added"
						? event.origin_session_id || undefined
						: undefined
				yield* dispatch(publication, originSessionId).pipe(Effect.orDie)
			}
		})
	}),
	{ retry: Schedule.max([Schedule.exponential("200 millis"), Schedule.recurs(6)]) },
)
