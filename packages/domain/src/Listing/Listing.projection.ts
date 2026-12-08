import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Agent } from "../Agent/Agent.aggregate.ts"
import { AgentArchived } from "../Agent/ArchiveAgent.command.ts"
import { AgentCreated } from "../Agent/CreateAgent.command.ts"
import { AgentUpdated } from "../Agent/UpdateAgent.command.ts"
import { AutomationArchived } from "../Automation/ArchiveAutomation.command.ts"
import { Automation } from "../Automation/Automation.aggregate.ts"
import { AutomationView } from "../Automation/AutomationView.view.ts"
import { AutomationRunControl } from "../Automation/AutomationRunControl.aggregate.ts"
import {
	AutomationRunExecutionOpened,
	AutomationRunExecutionQueued,
} from "../Automation/AutomationRunLifecycle.command.ts"
import {
	AutomationRunWaitOpened,
	AutomationRunWaitResolved,
} from "../Automation/AutomationRunWait.command.ts"
import {
	AutomationId,
	automationRunId,
	automationRunPosition,
	isInlineWorkflowRunId,
} from "../Automation/Automation.id.ts"
import { AutomationRunStarted } from "../Automation/RecordAutomationRunStarted.command.ts"
import { AutomationRunFailed } from "../Automation/RecordAutomationRunFailed.command.ts"
import {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "../Automation/RouteAutomationRun.command.ts"
import { AutomationCreated } from "../Automation/CreateAutomation.command.ts"
import { AutomationUpdated } from "../Automation/UpdateAutomation.command.ts"
import { Artifact } from "../Artifact/Artifact.aggregate.ts"
import { ArtifactCreated } from "../Artifact/CreateArtifact.command.ts"
import { ArtifactDeleted } from "../Artifact/DeleteArtifact.command.ts"
import { FileCreated } from "../File/CreateFile.command.ts"
import { FileDeleted } from "../File/DeleteFile.command.ts"
import { File } from "../File/File.aggregate.ts"
import { EnvironmentArchived } from "../Environment/ArchiveEnvironment.command.ts"
import { EnvironmentCreated } from "../Environment/CreateEnvironment.command.ts"
import { EnvironmentDeleted } from "../Environment/DeleteEnvironment.command.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import { EnvironmentUpdated } from "../Environment/UpdateEnvironment.command.ts"
import {
	SessionArchived,
	SessionDeleted,
	SessionStatusTerminated,
} from "../Session/ArchiveSession.command.ts"
import { SessionStatusIdle } from "../Session/CommitModelReply.command.ts"
import { SessionStatusRunning } from "../Session/SendUserMessage.command.ts"
import { memoryStoresOf } from "../Session/SessionResource.ts"
import { SessionCreated } from "../Session/CreateSession.command.ts"
import { MemoryStoreArchived } from "../Memory/ArchiveMemoryStore.command.ts"
import { MemoryStoreCreated } from "../Memory/CreateMemoryStore.command.ts"
import { MemoryStoreDeleted } from "../Memory/DeleteMemoryStore.command.ts"
import { MemoryStore } from "../Memory/MemoryStore.aggregate.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { ARCHIVED, DELETED, LISTED, ListingStore, listingSearchKey } from "./ListingStore.ts"
import type { ListingChange } from "./ListingStore.ts"

export class Listing extends Domain.Projection(
	"Listing",
	{
		from: [
			Agent,
			Environment,
			Session,
			Automation,
			AutomationRunControl,
			Artifact,
			MemoryStore,
			File,
		],
		key: Schema.String,
		keyOf: {
			Agent: ({ source }) => source.id,
			Environment: ({ source }) => source.id,
			Session: ({ source }) => source.id,
			Automation: ({ source }) => source.id,
			AutomationRunControl: ({ source }) => source.id,
			Artifact: ({ source }) => source.id,
			File: ({ source }) => source.id,
			MemoryStore: ({ source }) => source.id,
		},
		on: [
			AgentCreated,
			AgentUpdated,
			AgentArchived,
			EnvironmentCreated,
			EnvironmentUpdated,
			EnvironmentArchived,
			EnvironmentDeleted,
			SessionCreated,
			SessionArchived,
			SessionDeleted,
			SessionStatusRunning,
			SessionStatusIdle,
			SessionStatusTerminated,
			AutomationCreated,
			AutomationUpdated,
			AutomationArchived,
			AutomationRunStarted,
			AutomationRunFailed,
			AutomationRunSkipped,
			AutomationRunCompleted,
			AutomationRunCancelled,
			AutomationRunWaitOpened,
			AutomationRunWaitResolved,
			AutomationRunExecutionOpened,
			AutomationRunExecutionQueued,
			ArtifactCreated,
			ArtifactDeleted,
			FileCreated,
			FileDeleted,
			MemoryStoreCreated,
			MemoryStoreArchived,
			MemoryStoreDeleted,
		],
	},
	{
		description: "Indexes resource creation, status and settled deployment runs for listing.",
	},
) {}

const changeOf = ({
	key: id,
	event,
	envelope,
}: Pick<Projection.InputOf<typeof Listing>, "key" | "event" | "envelope">): ListingChange => {
	const created_at = DateTime.toEpochMillis(envelope.at)
	switch (event._tag) {
		case "agent.created":
		case "agent.updated":
			return {
				kind: "agent",
				id,
				...(event._tag === "agent.created" ? { workspace_id: event.workspace_id } : {}),
				created_at,
				agent_id: null,
				status: LISTED,
				...(event._tag === "agent.created" ? { resource_created_at: created_at } : {}),
				resource_name: { search: listingSearchKey(event.name), version: event.version },
			}
		case "agent.archived":
			return { kind: "agent", id, created_at, agent_id: null, status: ARCHIVED }
		case "environment.created":
		case "environment.updated":
			return {
				kind: "environment",
				id,
				...(event._tag === "environment.created" ? { workspace_id: event.workspace_id } : {}),
				created_at,
				agent_id: null,
				status: LISTED,
				...(event._tag === "environment.created" ? { resource_created_at: created_at } : {}),
				resource_name: { search: listingSearchKey(event.name), version: event.version },
			}
		case "environment.archived":
			return { kind: "environment", id, created_at, agent_id: null, status: ARCHIVED }
		case "environment.deleted":
			return { kind: "environment", id, created_at, agent_id: null, status: DELETED }
		case "session.created":
			return {
				kind: "session",
				id,
				workspace_id: event.workspace_id,
				created_at,
				agent_id: event.agent_id,
				status: LISTED,
				session_agent_version: event.agent_version,
				...(event.title === null ? {} : { session_title_search: listingSearchKey(event.title) }),
				...(event.automation_id === undefined ? {} : { deployment_id: event.automation_id }),
				memory_store_ids: memoryStoresOf(event.resources).map(
					({ memory_store_id }) => memory_store_id,
				),
				session_status: { value: "idle", requires_action: false, seq: envelope.seq },
			}
		case "session.status_running":
		case "session.status_idle":
		case "session.status_terminated":
			return {
				kind: "session",
				id,
				created_at,
				agent_id: null,
				status: LISTED,
				session_status: {
					value:
						event._tag === "session.status_running"
							? "running"
							: event._tag === "session.status_idle"
								? "idle"
								: "terminated",
					seq: envelope.seq,
					requires_action:
						event._tag === "session.status_idle" && event.stop_reason.type === "requires_action",
				},
			}
		case "session.archived":
			return { kind: "session", id, created_at, agent_id: null, status: ARCHIVED }
		case "session.deleted":
			return {
				kind: "session",
				id,
				created_at,
				agent_id: null,
				status: DELETED,
				session_title_search: "",
			}
		case "automation.created":
		case "automation.updated":
			return {
				kind: "automation",
				id,
				...(event._tag === "automation.created" ? { workspace_id: event.workspace_id } : {}),
				created_at,
				agent_id: event.agent_id,
				status: LISTED,
				resource_name: { search: listingSearchKey(event.name), version: envelope.seq },
			}
		case "automation.run_started":
		case "automation.run_failed":
		case "automation.run_skipped":
		case "automation.run_completed":
		case "automation.run_cancelled":
			return {
				kind: "deployment_run",
				id: automationRunId(id, event.run),
				created_at,
				agent_id: event.agent_id,
				status: LISTED,
				deployment_id: id,
				run_trigger: event.trigger,
				run_has_error: event._tag === "automation.run_failed",
				run_status:
					event._tag === "automation.run_started"
						? "started"
						: event._tag === "automation.run_skipped"
							? "skipped"
							: event._tag === "automation.run_cancelled"
								? "cancelled"
								: event._tag === "automation.run_completed"
									? "succeeded"
									: "failed",
			}
		case "automation_run.wait_opened":
		case "automation_run.execution_opened":
		case "automation_run.execution_queued":
			return {
				kind: "deployment_run",
				id,
				created_at,
				agent_id: null,
				status: LISTED,
				deployment_id: event.automation_id,
				run_trigger: event.trigger,
				run_status:
					event._tag === "automation_run.wait_opened"
						? "waiting"
						: event._tag === "automation_run.execution_queued"
							? "queued"
							: "running",
			}
		case "automation_run.wait_resolved":
			return {
				kind: "deployment_run",
				id,
				created_at,
				agent_id: null,
				status: LISTED,
				run_status: "running",
			}
		case "automation.archived":
			return { kind: "automation", id, created_at, agent_id: null, status: ARCHIVED }
		case "artifact.created":
			return {
				kind: "artifact",
				id,
				workspace_id: event.workspace_id,
				created_at,
				agent_id: null,
				status: LISTED,
				resource_name: { search: listingSearchKey(event.name), version: event.version },
			}
		case "artifact.deleted":
			return { kind: "artifact", id, created_at, agent_id: null, status: DELETED }
		case "file.created":
			return {
				kind: "file",
				id,
				workspace_id: event.workspace_id,
				created_at,
				agent_id: null,
				status: LISTED,
				file_name_search: listingSearchKey(event.filename),
				...(event.origin_session_id === "" ? {} : { file_session_id: event.origin_session_id }),
			}
		case "file.deleted":
			return { kind: "file", id, created_at, agent_id: null, status: DELETED }
		case "memory_store.created":
			return {
				kind: "memory_store",
				id,
				workspace_id: event.workspace_id,
				created_at,
				agent_id: null,
				status: LISTED,
			}
		case "memory_store.archived":
			return { kind: "memory_store", id, created_at, agent_id: null, status: ARCHIVED }
		case "memory_store.deleted":
			return { kind: "memory_store", id, created_at, agent_id: null, status: DELETED }
	}
}

export const LISTING_VERSION = 19

export const ListingLive = Listing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		const automations = yield* AutomationView
		const automationAggregates = yield* Automation
		const workspaceForAutomation = Effect.fnUntraced(function* (automationId: string) {
			const state = yield* automationAggregates.get(AutomationId.make(automationId))
			return state.workspace_id === "" ? DEFAULT_WORKSPACE_ID : WorkspaceId.make(state.workspace_id)
		})
		const write = Effect.fnUntraced(function* (
			batch: ReadonlyArray<Projection.InputOf<typeof Listing>>,
		) {
			const rawRows = batch.flatMap((input) =>
				isInlineWorkflowRunId(input.key) ||
				((input.event._tag === "file.created" || input.event._tag === "file.deleted") &&
					input.event.internal)
					? []
					: [changeOf(input)],
			)
			const runAutomationIds = new Set<string>()
			for (const row of rawRows) {
				if (row.kind === "deployment_run") {
					const automationId = row.deployment_id ?? automationRunPosition(row.id)?.id
					if (automationId !== undefined) {
						runAutomationIds.add(automationId)
					}
				}
			}
			const runWorkspaces = new Map<string, WorkspaceId>()
			for (const automationId of runAutomationIds) {
				runWorkspaces.set(automationId, yield* workspaceForAutomation(automationId))
			}
			const rows =
				runWorkspaces.size === 0
					? rawRows
					: rawRows.map((row) => {
							if (row.kind !== "deployment_run") {
								return row
							}
							const automationId = row.deployment_id ?? automationRunPosition(row.id)?.id
							const workspace_id =
								automationId === undefined ? undefined : runWorkspaces.get(automationId)
							return workspace_id === undefined ? row : { ...row, workspace_id }
						})
			const opening = batch.find(
				({ key, event }) =>
					!isInlineWorkflowRunId(key) &&
					(event._tag === "automation_run.execution_queued" ||
						event._tag === "automation_run.execution_opened"),
			)
			const position = opening === undefined ? undefined : automationRunPosition(opening.key)
			if (position === undefined) {
				return yield* store.record(rows)
			}

			// Run-control events can arrive well after the original firing. Backfill uses
			// the same retained firing to repair the creation time in an existing row.
			const automation = Automation.ref(position.id)
			yield* automations
				.waitFor(automation, { runs: { gte: position.run } }, { timeout: "5 seconds" })
				.pipe(Effect.orDie)
			const {
				entries: [firing],
			} = yield* automations.list(automation, {
				where: { _tag: "automation.fired", run: position.run },
				take: 1,
			})
			if (firing === undefined) {
				return yield* store.record(rows)
			}
			const resource_created_at = DateTime.toEpochMillis(firing.envelope.at)
			yield* store.record(rows.map((row) => ({ ...row, resource_created_at })))
		})
		return {
			write,
			// Only a deleted Session's tombstone survives a rewrite; its row is marked deleted.
			rewrite: Effect.fnUntraced(function* (batch) {
				const deleted = batch.flatMap(({ key, after, envelope }) =>
					after?._tag === "session.deleted" ? [changeOf({ key, event: after, envelope })] : [],
				)
				if (deleted.length > 0) {
					yield* store.record(deleted)
				}
			}),
		}
	}),
	{ batch: { size: 100 }, version: LISTING_VERSION },
)
