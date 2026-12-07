import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { ArchiveAgent } from "@checkfu/domain/Agent/ArchiveAgent.command"
import { ApiKey } from "@checkfu/domain/ApiKeys/ApiKey.aggregate"
import { ApiKeyId } from "@checkfu/domain/ApiKeys/ApiKey.id"
import { ArchiveApiKey } from "@checkfu/domain/ApiKeys/ArchiveApiKey.command"
import { Artifact } from "@checkfu/domain/Artifact/Artifact.aggregate"
import { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import { DeleteArtifact } from "@checkfu/domain/Artifact/DeleteArtifact.command"
import { ArchiveAutomation } from "@checkfu/domain/Automation/ArchiveAutomation.command"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import {
	AutomationState,
	EraseAutomationState,
	SealAutomationState,
} from "@checkfu/domain/Automation/AutomationState.aggregate"
import { WorkflowOutputs } from "@checkfu/domain/Automation/WorkflowOutputs.external"
import {
	AutomationSessionCursors,
	EraseAutomationSessionCursors,
	SealAutomationSessionCursors,
} from "@checkfu/domain/Automation/AutomationSessionCursors.aggregate"
import { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { BudgetId } from "@checkfu/domain/Budgets/Budget.id"
import { ArchiveBudget, WorkspaceBudget } from "@checkfu/domain/Budgets/WorkspaceBudget.aggregate"
import { DeleteEnvironment } from "@checkfu/domain/Environment/DeleteEnvironment.command"
import { Environment } from "@checkfu/domain/Environment/Environment.aggregate"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import {
	AdvanceErasureStage,
	CompleteErasureJob,
	ErasureJob,
	MarkErasureBlocked,
} from "@checkfu/domain/Erasure/ErasureJob.aggregate"
import type { ErasureJobId } from "@checkfu/domain/Erasure/ErasureJob.id"
import { DeleteFile } from "@checkfu/domain/File/DeleteFile.command"
import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import { DELETED, ListingStore } from "@checkfu/domain/Listing/ListingStore"
import type { ListingChange, ListingKind } from "@checkfu/domain/Listing/ListingStore"
import { DeleteMemoryStore } from "@checkfu/domain/Memory/DeleteMemoryStore.command"
import { MemoryStore } from "@checkfu/domain/Memory/MemoryStore.aggregate"
import { MemoryStoreId } from "@checkfu/domain/Memory/MemoryStore.id"
import { ArchiveSession } from "@checkfu/domain/Session/ArchiveSession.command"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { DeleteVault } from "@checkfu/domain/Vault/DeleteVault.command"
import { Vault } from "@checkfu/domain/Vault/Vault.aggregate"
import { VaultId } from "@checkfu/domain/Vault/Vault.id"
import { DeleteWebhookEndpoint } from "@checkfu/domain/Webhook/DeleteWebhookEndpoint.command"
import { WebhookEndpoint } from "@checkfu/domain/Webhook/WebhookEndpoint.aggregate"
import { WebhookEvents } from "@checkfu/domain/Webhook/WebhookEvents.external"
import { WebhookId } from "@checkfu/domain/Webhook/Webhook.id"
import { BeginWorkspaceErasure } from "@checkfu/domain/Workspaces/BeginWorkspaceErasure.command"
import { CompleteWorkspaceErasure } from "@checkfu/domain/Workspaces/CompleteWorkspaceErasure.command"
import { Workspace } from "@checkfu/domain/Workspaces/Workspace.aggregate"
import { SessionId as SdkSessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ArtifactStore } from "../Artifacts/ArtifactStore.ts"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { FileStore } from "../Files/FileStore.ts"
import { UsageStore } from "../Usage/UsageStore.ts"

const listAllIds = (
	listing: ListingStore["Service"],
	kind: ListingKind,
	workspaceId: WorkspaceId,
	options?: { readonly sessionId?: string; readonly agentId?: string | null },
) =>
	Effect.gen(function* () {
		const ids: Array<string> = []
		let after: string | undefined
		for (let page = 0; page < 50; page += 1) {
			const res = yield* listing.page(
				{
					kind,
					workspace_id: workspaceId,
					include_archived: true,
					agent_id: options?.agentId ?? null,
					...(options?.sessionId === undefined ? {} : { session_id: options.sessionId }),
					order: "asc",
				},
				{ take: 100, after },
			)
			for (const entry of res.entries) {
				ids.push(entry.id)
			}
			if (res.cursor === null) {
				break
			}
			after = res.cursor
		}
		return ids
	})

const truncateReason = (error: unknown): string => {
	const raw =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: JSON.stringify(error)
	const trimmed = raw.trim()
	return trimmed.length === 0 ? "Erasure sink failed." : trimmed.slice(0, 500)
}

export const makeErasureExecutor = Effect.gen(function* () {
	const jobs = yield* ErasureJob
	const workspaces = yield* Workspace
	const sessions = yield* Session
	const agents = yield* Agent
	const environments = yield* Environment
	const automations = yield* Automation
	const automationStates = yield* AutomationState
	const sessionCursors = yield* AutomationSessionCursors
	const workflowOutputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))
	const artifacts = yield* Artifact
	const files = yield* File
	const memoryStores = yield* MemoryStore
	const vaults = yield* Vault
	const webhooks = yield* WebhookEndpoint
	const budgets = yield* WorkspaceBudget
	const apiKeys = yield* ApiKey
	const listing = yield* ListingStore
	const artifactStore = yield* ArtifactStore
	const fileStore = yield* FileStore
	const usageStore = yield* UsageStore
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))

	return (erasureJobId: ErasureJobId) =>
		Effect.gen(function* () {
			const initial = yield* jobs.get(erasureJobId)
			if (initial.status === "" || initial.status === "completed") {
				return initial
			}
			const workspaceId = WorkspaceId.make(initial.workspace_id)
			let objectsPurged = initial.objects_purged
			let storagePurged = initial.storage_purged
			let indexPurged = initial.index_purged

			const run = Effect.gen(function* () {
				yield* jobs.send(
					new AdvanceErasureStage({
						erasure_job_id: erasureJobId,
						stage: "fencing",
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					}),
				)

				if (initial.scope_kind === "session") {
					const sessionId = SessionId.make(initial.target_session_id)
					yield* sessions.send(new ArchiveSession({ session_id: sessionId })).pipe(Effect.ignore)
					objectsPurged += 1

					yield* jobs.send(
						new AdvanceErasureStage({
							erasure_job_id: erasureJobId,
							stage: "purging_objects",
							objects_purged: objectsPurged,
							storage_purged: storagePurged,
							index_purged: indexPurged,
						}),
					)

					const sessionFileIds = yield* listAllIds(listing, "file", workspaceId, {
						sessionId: initial.target_session_id,
					})
					for (const id of sessionFileIds) {
						yield* files.send(new DeleteFile({ file_id: FileId.make(id) })).pipe(Effect.ignore)
						objectsPurged += 1
					}

					yield* jobs.send(
						new AdvanceErasureStage({
							erasure_job_id: erasureJobId,
							stage: "purging_storage",
							objects_purged: objectsPurged,
							storage_purged: storagePurged,
							index_purged: indexPurged,
						}),
					)

					for (const id of sessionFileIds) {
						yield* fileStore.purge(id)
						storagePurged += 1
					}

					yield* jobs.send(
						new AdvanceErasureStage({
							erasure_job_id: erasureJobId,
							stage: "purging_index",
							objects_purged: objectsPurged,
							storage_purged: storagePurged,
							index_purged: indexPurged,
						}),
					)

					const deletedUsage = yield* usageStore.deleteBySession(
						workspaceId,
						SdkSessionId.make(initial.target_session_id),
					)
					indexPurged += deletedUsage
					const now = yield* Clock.currentTimeMillis
					yield* listing.record([
						{
							kind: "session",
							id: initial.target_session_id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						},
					])
					indexPurged += 1
				} else {
					const wsState = yield* workspaces.get(workspaceId)
					if (wsState.status !== "erasing" && wsState.status !== "erased") {
						yield* workspaces.send(
							new BeginWorkspaceErasure({
								workspace_id: workspaceId,
								allow_default: false,
							}),
						)
					}

					yield* jobs.send(
						new AdvanceErasureStage({
							erasure_job_id: erasureJobId,
							stage: "purging_objects",
							objects_purged: objectsPurged,
							storage_purged: storagePurged,
							index_purged: indexPurged,
						}),
					)

					const sessionIds = yield* listAllIds(listing, "session", workspaceId)
					const agentIds = yield* listAllIds(listing, "agent", workspaceId)
					const envIds = yield* listAllIds(listing, "environment", workspaceId)
					const automationIds = yield* listAllIds(listing, "automation", workspaceId)
					const artifactIds = yield* listAllIds(listing, "artifact", workspaceId)
					const fileIds = yield* listAllIds(listing, "file", workspaceId)
					const memoryStoreIds = yield* listAllIds(listing, "memory_store", workspaceId)
					const vaultIds = yield* listAllIds(listing, "vault", workspaceId)
					const webhookIds = yield* listAllIds(listing, "webhook", workspaceId)
					const budgetIds = yield* listAllIds(listing, "budget", workspaceId)
					const apiKeyIds = yield* listAllIds(listing, "api_key", workspaceId, {
						agentId: workspaceId,
					})

					for (const id of sessionIds) {
						yield* sessions
							.send(new ArchiveSession({ session_id: SessionId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of automationIds) {
						yield* automations
							.send(new ArchiveAutomation({ automation_id: AutomationId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of agentIds) {
						yield* agents.send(new ArchiveAgent({ agent_id: AgentId.make(id) })).pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of envIds) {
						yield* environments
							.send(new DeleteEnvironment({ environment_id: EnvironmentId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of artifactIds) {
						yield* artifacts
							.send(new DeleteArtifact({ artifact_id: ArtifactId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of fileIds) {
						yield* files.send(new DeleteFile({ file_id: FileId.make(id) })).pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of memoryStoreIds) {
						yield* memoryStores
							.send(new DeleteMemoryStore({ memory_store_id: MemoryStoreId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of vaultIds) {
						yield* vaults.send(new DeleteVault({ vault_id: VaultId.make(id) })).pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of webhookIds) {
						yield* webhooks
							.send(new DeleteWebhookEndpoint({ webhook_id: WebhookId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of budgetIds) {
						yield* budgets
							.send(new ArchiveBudget({ budget_id: BudgetId.make(id), workspace_id: workspaceId }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of apiKeyIds) {
						yield* apiKeys
							.send(new ArchiveApiKey({ api_key_id: ApiKeyId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}

					yield* jobs.send(
						new AdvanceErasureStage({
							erasure_job_id: erasureJobId,
							stage: "purging_storage",
							objects_purged: objectsPurged,
							storage_purged: storagePurged,
							index_purged: indexPurged,
						}),
					)

					for (const id of automationIds) {
						const automation_id = AutomationId.make(id)
						if (workflowOutputs !== undefined) {
							yield* workflowOutputs.eraseAutomation({ workspace_id: workspaceId, automation_id })
						}
						yield* automationStates.send(new SealAutomationState({ automation_id }))
						const receipt = yield* automationStates.rewrite(
							automation_id,
							new EraseAutomationState(),
							{
								rewriteId: `workspace-erasure/${erasureJobId}`,
							},
						)
						yield* automationStates.rewritten(receipt)
						yield* sessionCursors.send(new SealAutomationSessionCursors({ automation_id }))
						const cursors = yield* sessionCursors.rewrite(
							automation_id,
							new EraseAutomationSessionCursors(),
							{ rewriteId: `workspace-erasure/${erasureJobId}` },
						)
						yield* sessionCursors.rewritten(cursors)
						storagePurged += 1
					}
					for (const id of artifactIds) {
						yield* artifactStore.purge(id)
						storagePurged += 1
					}
					for (const id of fileIds) {
						yield* fileStore.purge(id)
						storagePurged += 1
					}

					yield* jobs.send(
						new AdvanceErasureStage({
							erasure_job_id: erasureJobId,
							stage: "purging_index",
							objects_purged: objectsPurged,
							storage_purged: storagePurged,
							index_purged: indexPurged,
						}),
					)

					const deletedUsage = yield* usageStore.deleteByWorkspace(workspaceId)
					indexPurged += deletedUsage
					const now = yield* Clock.currentTimeMillis
					const listingPurges: Array<ListingChange> = [
						...sessionIds.map((id): ListingChange => ({
							kind: "session",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...agentIds.map((id): ListingChange => ({
							kind: "agent",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...envIds.map((id): ListingChange => ({
							kind: "environment",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...automationIds.map((id): ListingChange => ({
							kind: "automation",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
					]
					if (listingPurges.length > 0) {
						yield* listing.record(listingPurges)
						indexPurged += listingPurges.length
					}

					yield* workspaces
						.send(new CompleteWorkspaceErasure({ workspace_id: workspaceId }))
						.pipe(Effect.ignore)
				}

				yield* jobs.send(
					new CompleteErasureJob({
						erasure_job_id: erasureJobId,
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					}),
				)
				yield* appendWorkspaceAudit({
					workspace_id: workspaceId,
					action: "erasure_job.completed",
					resource_id: erasureJobId,
					detail: {
						scope_kind: initial.scope_kind,
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					},
				})
				if (webhookEvents?.publishCustom !== undefined) {
					yield* webhookEvents
						.publishCustom({
							event_id: `wevt_${erasureJobId}_completed`,
							event_type: "erasure_job.completed",
							resource_type: "erasure_job",
							resource_id: erasureJobId,
							workspace_id: workspaceId,
							occurred_at: yield* Clock.currentTimeMillis,
							data: {
								id: erasureJobId,
								scope_kind: initial.scope_kind,
								objects_purged: objectsPurged,
								storage_purged: storagePurged,
								index_purged: indexPurged,
							},
						})
						.pipe(Effect.ignore)
				}
			})

			yield* run.pipe(
				Effect.catchCause((cause) => {
					if (Cause.hasInterruptsOnly(cause)) {
						return Effect.interrupt
					}
					const reason = truncateReason(Cause.squash(cause))
					return jobs
						.send(new MarkErasureBlocked({ erasure_job_id: erasureJobId, reason }))
						.pipe(Effect.ignore)
				}),
			)
			return yield* jobs.get(erasureJobId)
		})
})

export const executeErasureJob = (erasureJobId: ErasureJobId) =>
	Effect.flatMap(makeErasureExecutor, (run) => run(erasureJobId))
