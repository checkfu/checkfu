import { Agent, AgentId, ArchiveAgent } from "@checkfu/domain/Agent"
import { ApiKey, ApiKeyId, ArchiveApiKey } from "@checkfu/domain/ApiKeys"
import { Artifact, ArtifactId, DeleteArtifact } from "@checkfu/domain/Artifact"
import {
	ArchiveAutomation,
	Automation,
	AutomationId,
	EraseMcpEventFiring,
	EraseMcpEventSubscription,
	McpEventFiring,
	McpEventSubscription,
	SealMcpEventFiring,
	SealMcpEventSubscription,
	makeCloseAndArchiveSessionAutomations,
} from "@checkfu/domain/Automation"
import { BudgetId, ArchiveBudget, WorkspaceBudget } from "@checkfu/domain/Budgets"
import { DeleteEnvironment, Environment, EnvironmentId } from "@checkfu/domain/Environment"
import {
	AdvanceErasureStage,
	CompleteErasureJob,
	ErasureJob,
	MarkErasureBlocked,
} from "@checkfu/domain/Erasure"
import type { ErasureJobId } from "@checkfu/domain/Erasure"
import { DeleteFile, File, FileId } from "@checkfu/domain/File"
import { DELETED, ListingStore } from "@checkfu/domain/Listing"
import type { ListingChange, ListingKind } from "@checkfu/domain/Listing"
import { DeleteMemoryStore, MemoryStore, MemoryStoreId } from "@checkfu/domain/Memory"
import {
	ArchiveSession,
	DeleteSession,
	Harness,
	Session,
	SessionId,
	SessionView,
} from "@checkfu/domain/Session"
import { DeleteVault, Vault, VaultId } from "@checkfu/domain/Vault"
import {
	DeleteWebhookEndpoint,
	WebhookEndpoint,
	WebhookEvents,
	WebhookId,
} from "@checkfu/domain/Webhook"
import {
	BeginWorkspaceErasure,
	CompleteWorkspaceErasure,
	Workspace,
} from "@checkfu/domain/Workspaces"
import { SessionId as SdkSessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ArtifactStore } from "../Artifacts/ArtifactStore.ts"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { FileStore } from "../Files/FileStore.ts"
import { UsageStore } from "../Usage/UsageStore.ts"
import { makeAutomationStorageErasure } from "./AutomationStorage.ts"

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

class SessionRuntimeUnavailable extends Data.TaggedError("SessionRuntimeUnavailable")<{
	readonly message: string
}> {}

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
	const sessionViews = yield* SessionView
	const harness = yield* Harness
	const closeAndArchiveSessionAutomations = yield* makeCloseAndArchiveSessionAutomations
	const agents = yield* Agent
	const environments = yield* Environment
	const automations = yield* Automation
	const mcpEventSubscriptions = yield* McpEventSubscription
	const mcpEventFirings = yield* McpEventFiring
	const eraseAutomationStorage = yield* makeAutomationStorageErasure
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

	const fenceSession = (sessionId: SessionId) =>
		Effect.gen(function* () {
			const before = yield* sessions.get(sessionId)
			if (before._tag === "Uninitialized" || before._tag === "AdmissionFenced") {
				return null
			}
			let generation =
				before._tag === "Idle" || before._tag === "Running" ? (before.runtime?.generation ?? 0) : 0
			if (before._tag !== "Deleted") {
				const archived = yield* sessions.send(new ArchiveSession({ session_id: sessionId })).pipe(
					Effect.asSome,
					Effect.catchTag("SessionNotFound", () => Effect.succeedNone),
				)
				if (Option.isSome(archived)) {
					const view = Option.getOrNull(
						yield* sessionViews
							.get(Session.ref(sessionId), { atLeast: archived.value })
							.pipe(Effect.orElseSucceed(Option.none)),
					)
					if (view === null) {
						return yield* new SessionRuntimeUnavailable({
							message: `Session ${sessionId} runtime could not be read for erasure.`,
						})
					}
					generation = Math.max(generation, view.runtime?.generation ?? 0)
					const {
						entries: [termination],
					} = yield* sessionViews.list(Session.ref(sessionId), {
						take: 1,
						order: "desc",
						where: { _tag: "session.status_terminated" },
					})
					const stopped = termination?.event
					if (stopped?._tag === "session.status_terminated" && stopped.running_turn !== null) {
						yield* harness.interrupt({
							session_id: sessionId,
							turn: stopped.running_turn,
							...(stopped.runtime === undefined ? {} : { runtime: stopped.runtime }),
						})
					}
				}
			}
			return { sessionId, generation } as const
		})

	const purgeSessionRuntime = (
		target: { readonly sessionId: SessionId; readonly generation: number },
		rewriteId: string,
	) =>
		Effect.gen(function* () {
			yield* harness.eraseSession({
				session_id: target.sessionId,
				generation: target.generation,
			})
			yield* closeAndArchiveSessionAutomations(target.sessionId)
			const current = yield* sessions.get(target.sessionId)
			if (
				current._tag !== "Uninitialized" &&
				current._tag !== "AdmissionFenced" &&
				current._tag !== "Deleted"
			) {
				const receipt = yield* sessions.rewrite(target.sessionId, new DeleteSession(), {
					rewriteId,
				})
				yield* sessions.rewritten(receipt)
			}
		})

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
					const fencedSession = yield* fenceSession(sessionId)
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

					if (fencedSession !== null) {
						yield* purgeSessionRuntime(fencedSession, `session-erasure/${erasureJobId}`)
						storagePurged += 1
					}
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
					const mcpEventSubscriptionIds = yield* listAllIds(
						listing,
						"mcp_event_subscription",
						workspaceId,
					)
					const mcpEventFiringIds = yield* listAllIds(listing, "mcp_event_firing", workspaceId)
					const artifactIds = yield* listAllIds(listing, "artifact", workspaceId)
					const fileIds = yield* listAllIds(listing, "file", workspaceId)
					const memoryStoreIds = yield* listAllIds(listing, "memory_store", workspaceId)
					const vaultIds = yield* listAllIds(listing, "vault", workspaceId)
					const webhookIds = yield* listAllIds(listing, "webhook", workspaceId)
					const budgetIds = yield* listAllIds(listing, "budget", workspaceId)
					const apiKeyIds = yield* listAllIds(listing, "api_key", workspaceId, {
						agentId: workspaceId,
					})

					const fencedSessions: Array<{
						readonly sessionId: SessionId
						readonly generation: number
					}> = []
					for (const id of sessionIds) {
						const fenced = yield* fenceSession(SessionId.make(id))
						if (fenced !== null) {
							fencedSessions.push(fenced)
						}
						objectsPurged += 1
					}
					for (const fenced of fencedSessions) {
						yield* purgeSessionRuntime(fenced, `workspace-erasure/${erasureJobId}`)
						storagePurged += 1
					}
					for (const id of automationIds) {
						yield* automations
							.send(new ArchiveAutomation({ automation_id: AutomationId.make(id) }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of mcpEventSubscriptionIds) {
						yield* mcpEventSubscriptions
							.send(new SealMcpEventSubscription({ subscription_id: id }))
							.pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const id of mcpEventFiringIds) {
						yield* mcpEventFirings
							.send(new SealMcpEventFiring({ receipt_id: id }))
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

					for (const fenced of fencedSessions) {
						yield* purgeSessionRuntime(fenced, `workspace-erasure/${erasureJobId}`)
						storagePurged += 1
					}
					for (const id of automationIds) {
						yield* eraseAutomationStorage({
							workspaceId,
							automationId: AutomationId.make(id),
							rewriteId: `workspace-erasure/${erasureJobId}`,
						})
						storagePurged += 1
					}
					for (const id of mcpEventSubscriptionIds) {
						const rewritten = yield* mcpEventSubscriptions.rewrite(
							id,
							new EraseMcpEventSubscription(),
							{ rewriteId: `workspace-erasure/${erasureJobId}` },
						)
						yield* mcpEventSubscriptions.rewritten(rewritten)
						storagePurged += 1
					}
					for (const id of mcpEventFiringIds) {
						const rewritten = yield* mcpEventFirings.rewrite(id, new EraseMcpEventFiring(), {
							rewriteId: `workspace-erasure/${erasureJobId}`,
						})
						yield* mcpEventFirings.rewritten(rewritten)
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
						...mcpEventSubscriptionIds.map((id): ListingChange => ({
							kind: "mcp_event_subscription",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...mcpEventFiringIds.map((id): ListingChange => ({
							kind: "mcp_event_firing",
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
