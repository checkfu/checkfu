import type { RuntimeContext } from "alchemy/RuntimeContext"
import { AutomationId, automationRunId } from "@checkfu/domain/Automation"
import { DELETED, ListingStore } from "@checkfu/domain/Listing"
import type { ListingChange, ListingKind } from "@checkfu/domain/Listing"
import { Harness, SessionId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { SessionId as SdkSessionId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import { ArtifactStore } from "../Artifacts/ArtifactStore.ts"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { VaultCustodySettler } from "../Connection/VaultCustodySettler.ts"
import { FileStore } from "../Files/FileStore.ts"
import { McpEventRunner } from "../Incoming/McpEventRunner.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { decodeSessionRuntimeJson } from "../Session/SessionSnapshotCodec.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantStub } from "../Tenant/TenantClient.ts"
import { UsageStore } from "../Usage/UsageStore.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import { makeAutomationStorageErasure } from "./AutomationStorage.ts"
import { runDurableErasure } from "./DurableErasure.ts"
import type { DurableErasurePorts, DurableErasureTargets } from "./DurableErasure.ts"

export interface ErasureObjectStorageService {
	readonly deleteKeys: (keys: ReadonlyArray<string>) => Effect.Effect<void>
	readonly deletePrefix: (prefix: string) => Effect.Effect<number>
}

export const ErasureObjectStorage = Context.Reference<ErasureObjectStorageService>(
	"@checkfu/api/Erasure/ErasureObjectStorage",
	{
		defaultValue: () => ({
			deleteKeys: () => Effect.void,
			deletePrefix: () => Effect.succeed(0),
		}),
	},
)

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

const collectCursorPages = <T>(
	fetchPage: (cursor?: string) => Effect.Effect<{
		readonly data: ReadonlyArray<T>
		readonly next_cursor: string | null
	}>,
) =>
	Effect.gen(function* () {
		const items: Array<T> = []
		let cursor: string | undefined
		for (let page = 0; page < 50; page += 1) {
			const res = yield* fetchPage(cursor)
			items.push(...res.data)
			if (res.next_cursor === null) {
				break
			}
			cursor = res.next_cursor
		}
		return items
	})

const collectVaultPages = (tenant: TenantStub, workspaceId: WorkspaceId) =>
	Effect.gen(function* () {
		const items: Array<{ readonly id: string }> = []
		let pageToken: string | undefined
		for (let page = 0; page < 50; page += 1) {
			const res = yield* tenant.listVaults({
				workspace_id: workspaceId,
				include_archived: true,
				order: "asc",
				limit: 200,
				...(pageToken === undefined ? {} : { page: pageToken }),
			})
			for (const vault of res.data) {
				items.push({ id: vault.id })
			}
			if (res.next_page === null) {
				break
			}
			pageToken = res.next_page
		}
		return items
	})

const collectSessionIndexIds = (tenant: TenantStub) =>
	Effect.gen(function* () {
		const ids: Array<string> = []
		let cursor: string | undefined
		for (let page = 0; page < 50; page += 1) {
			const res = yield* tenant.listSessionsIndex({
				includeArchived: true,
				limit: 200,
				...(cursor === undefined ? {} : { cursor }),
			})
			for (const row of res.data) {
				ids.push(row.id)
			}
			if (res.nextCursor === null) {
				break
			}
			cursor = res.nextCursor
		}
		return ids
	})

const unionIds = (...lists: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
	const seen = new Set<string>()
	for (const list of lists) {
		for (const id of list) {
			seen.add(id)
		}
	}
	return [...seen]
}

interface FencedSession {
	readonly sessionId: SessionId
	readonly generation: number
	readonly lineageId: string
	readonly refName: string
	readonly harnessHomeRef: string
}

class DurableErasureFailed extends Data.TaggedError("DurableErasureFailed")<{
	readonly cause: unknown
}> {}

const truncateReason = (error: unknown): string => {
	const unwrapped =
		Predicate.isTagged(error, "DurableErasureFailed") && Predicate.hasProperty(error, "cause")
			? error.cause
			: error
	const raw =
		unwrapped instanceof Error
			? unwrapped.message
			: typeof unwrapped === "string"
				? unwrapped
				: JSON.stringify(unwrapped)
	const trimmed = raw.trim()
	return trimmed.length === 0 ? "Erasure sink failed." : trimmed.slice(0, 500)
}

export const makeErasureExecutor = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const sessionRunner = yield* SessionRunner
	const sessionClient = yield* SessionClient
	const automationClient = yield* AutomationClient
	const automationExecutor = Option.getOrUndefined(
		yield* Effect.serviceOption(AutomationRunExecutor),
	)
	const repoClient = Option.getOrUndefined(yield* Effect.serviceOption(RepoClient))
	const harness = Option.getOrUndefined(yield* Effect.serviceOption(Harness))
	const mcpEventRunner = yield* McpEventRunner
	const vaultSettler = Option.getOrUndefined(yield* Effect.serviceOption(VaultCustodySettler))
	const eraseAutomationStorage = yield* makeAutomationStorageErasure
	const objectStorage = yield* ErasureObjectStorage
	const listing = yield* ListingStore
	const artifactStore = yield* ArtifactStore
	const fileStore = yield* FileStore
	const usageStore = yield* UsageStore
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))

	const fenceSession = (sessionId: SessionId, workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const stub = sessionClient.forSession(sessionId)
			const meta = yield* stub.getMeta().pipe(Effect.catchDefect(() => Effect.succeed(null)))
			if (meta === null || meta.tenantId !== workspaceId) {
				return null
			}
			const beforeDetails = yield* stub.getDetails()
			let generation = decodeSessionRuntimeJson(beforeDetails.runtime_json)?.generation ?? 0
			if (!beforeDetails.deleted) {
				yield* sessionRunner.archiveSession(sessionId, workspaceId)
				const afterDetails = yield* stub.getDetails()
				generation = Math.max(
					generation,
					decodeSessionRuntimeJson(afterDetails.runtime_json)?.generation ?? 0,
				)
			}
			return {
				sessionId,
				generation,
				lineageId: meta.lineageId,
				refName: meta.refName,
				harnessHomeRef: meta.harnessHomeRef,
			} satisfies FencedSession
		})

	const makeDurablePorts = (
		workspaceId: WorkspaceId,
		runPromise: <A>(effect: Effect.Effect<A, never, RuntimeContext>) => Promise<A>,
	): DurableErasurePorts => ({
		deleteRepoRefsAndGc: (lineageId, refs) =>
			repoClient === undefined
				? Promise.resolve({ deletedBlobs: 0 })
				: runPromise(
						Effect.map(repoClient.forLineage(lineageId).deleteRefsAndGc(refs), (gc) => ({
							deletedBlobs: gc.deletedBlobs,
						})),
					),
		deleteR2Keys: (keys) => runPromise(objectStorage.deleteKeys(keys)),
		deleteR2Prefix: (prefix) => runPromise(objectStorage.deletePrefix(prefix)),
		eraseSessionDO: (sessionId) =>
			runPromise(
				Effect.gen(function* () {
					const stub = sessionClient.forSession(sessionId)
					const meta = yield* stub.getMeta().pipe(Effect.catchDefect(() => Effect.succeed(null)))
					if (meta !== null && meta.tenantId !== workspaceId) {
						return
					}
					yield* sessionRunner
						.deleteSession(SessionId.make(sessionId), workspaceId)
						.pipe(Effect.catchDefect(() => Effect.succeed(false)))
					yield* stub.erase()
				}),
			),
		deleteSessionIndex: (sessionId) =>
			runPromise(
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					yield* tenants.directory.deleteSessionDirectory(sessionId).pipe(Effect.ignore)
					yield* listing.record([
						{
							kind: "session",
							id: sessionId,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						},
					])
				}),
			),
		eraseAutomationRunDO: (runId) =>
			runPromise(
				Effect.gen(function* () {
					const runStub = automationClient.forRun(runId)
					const meta = yield* runStub.getRun()
					if (meta !== null && meta.tenantId !== workspaceId) {
						return
					}
					yield* runStub.patchDetails({
						delivery_body: null,
						delivery_sealed: true,
						delivery_erased: true,
					})
					yield* runStub.erase()
				}),
			),
		eraseAutomationDO: (automationId) =>
			runPromise(
				Effect.gen(function* () {
					const autoStub = automationClient.forAutomation(automationId)
					const config = yield* autoStub.getConfig()
					if (config !== null && config.tenantId !== workspaceId) {
						return
					}
					yield* autoStub.erase()
					yield* tenants.directory.deleteAutomationDirectory(automationId).pipe(Effect.ignore)
				}),
			),
	})

	return (workspaceId: WorkspaceId, erasureJobId: string) =>
		Effect.gen(function* () {
			const runPromise = Effect.runPromiseWith(yield* Effect.context<RuntimeContext>())
			const tenant = tenants.forTenant(workspaceId)
			const initial = yield* tenant.getErasureJob(erasureJobId)
			if (initial === null || initial.status === "completed") {
				return initial
			}
			let objectsPurged = initial.objects_purged
			let storagePurged = initial.storage_purged
			let indexPurged = initial.index_purged

			const run = Effect.gen(function* () {
				yield* tenant.advanceErasureJobStage({
					id: erasureJobId,
					stage: "fencing",
					objects_purged: objectsPurged,
					storage_purged: storagePurged,
					index_purged: indexPurged,
				})

				if (initial.scope_kind === "session") {
					const sessionId = SessionId.make(initial.target_session_id)
					const fencedSession = yield* fenceSession(sessionId, workspaceId)
					objectsPurged += 1

					yield* tenant.advanceErasureJobStage({
						id: erasureJobId,
						stage: "purging_objects",
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					})

					const listedSessionFileIds = yield* listAllIds(listing, "file", workspaceId, {
						sessionId: initial.target_session_id,
					})
					const tenantSessionFiles = yield* collectCursorPages((cursor) =>
						tenant.listFiles({
							workspace_id: workspaceId,
							include_internal: true,
							session_id: initial.target_session_id,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const sessionFileIds = unionIds(
						listedSessionFileIds,
						tenantSessionFiles.map((file) => file.id),
					)
					const verifiedSessionFileIds: Array<string> = []
					for (const id of sessionFileIds) {
						const file = yield* tenant.getFile(id)
						if (file === null || file.workspace_id === workspaceId) {
							if (file !== null) {
								yield* tenant.deleteFile(id).pipe(Effect.ignore)
								yield* tenants.directory.deleteFileDirectory(id).pipe(Effect.ignore)
							}
							verifiedSessionFileIds.push(id)
						}
						objectsPurged += 1
					}

					yield* tenant.advanceErasureJobStage({
						id: erasureJobId,
						stage: "purging_storage",
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					})

					if (fencedSession !== null) {
						if (harness !== undefined) {
							yield* harness.eraseSession({
								session_id: fencedSession.sessionId,
								generation: fencedSession.generation,
							})
						}
						if (automationExecutor !== undefined) {
							yield* automationExecutor.closeAndArchiveSessionAutomations(
								fencedSession.sessionId,
								workspaceId,
							)
						}
						const targets: DurableErasureTargets = {
							tenantId: workspaceId,
							sessions: [
								{
									sessionId: fencedSession.sessionId,
									lineageId: fencedSession.lineageId,
									refName: fencedSession.refName,
									harnessHomeRef: fencedSession.harnessHomeRef,
								},
							],
							automationIds: [],
							automationRunIds: [],
						}
						yield* Effect.tryPromise({
							try: () => runDurableErasure(targets, makeDurablePorts(workspaceId, runPromise)),
							catch: (cause) => new DurableErasureFailed({ cause }),
						})
						storagePurged += 1
					}
					for (const id of verifiedSessionFileIds) {
						yield* fileStore.purge(id)
						storagePurged += 1
					}

					yield* tenant.advanceErasureJobStage({
						id: erasureJobId,
						stage: "purging_index",
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					})

					const deletedUsage = yield* usageStore.deleteBySession(
						workspaceId,
						SdkSessionId.make(initial.target_session_id),
					)
					indexPurged += deletedUsage
					const now = yield* Clock.currentTimeMillis
					const sessionListingPurges: Array<ListingChange> = [
						{
							kind: "session",
							id: initial.target_session_id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						},
						...verifiedSessionFileIds.map((id): ListingChange => ({
							kind: "file",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
					]
					yield* listing.record(sessionListingPurges)
					indexPurged += sessionListingPurges.length
				} else {
					const wsState = yield* tenants.directory.getWorkspace(workspaceId)
					if (wsState !== null && wsState.status !== "erasing" && wsState.status !== "erased") {
						yield* tenants.directory.beginWorkspaceErasure(workspaceId, false)
					}

					yield* tenant.advanceErasureJobStage({
						id: erasureJobId,
						stage: "purging_objects",
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					})

					const listedSessionIds = yield* listAllIds(listing, "session", workspaceId)
					const indexedSessionIds = yield* collectSessionIndexIds(tenant)
					const sessionIds = unionIds(listedSessionIds, indexedSessionIds)

					const listedAgentIds = yield* listAllIds(listing, "agent", workspaceId)
					const tenantAgents = yield* collectCursorPages((cursor) =>
						tenant.listAgentsV2({
							workspace_id: workspaceId,
							include_archived: true,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const agentIds = unionIds(
						listedAgentIds,
						tenantAgents.map((agent) => agent.id),
					)

					const listedEnvIds = yield* listAllIds(listing, "environment", workspaceId)
					const tenantEnvs = yield* collectCursorPages((cursor) =>
						tenant.listEnvironmentsV2({
							workspace_id: workspaceId,
							include_archived: true,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const envIds = unionIds(
						listedEnvIds,
						tenantEnvs.map((env) => env.id),
					)

					const mcpEventSubscriptions = yield* tenant.listMcpEventSubscriptions({
						workspace_id: workspaceId,
					})
					const mcpEventSubscriptionIds = mcpEventSubscriptions.map((sub) => sub.id)
					const subAutomationIds = mcpEventSubscriptions.flatMap((sub) =>
						sub.configuration !== null && sub.configuration.workspace_id === workspaceId
							? [sub.configuration.automation_id]
							: [],
					)
					const listedAutomationIds = yield* listAllIds(listing, "automation", workspaceId)
					const automationIds = unionIds(listedAutomationIds, subAutomationIds)
					const listedRunIds = yield* listAllIds(listing, "deployment_run", workspaceId)
					const mcpEventFiringIds = yield* listAllIds(listing, "mcp_event_firing", workspaceId)

					const listedArtifactIds = yield* listAllIds(listing, "artifact", workspaceId)
					const tenantArtifacts = yield* collectCursorPages((cursor) =>
						tenant.listArtifactsV2({
							workspace_id: workspaceId,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const artifactIds = unionIds(
						listedArtifactIds,
						tenantArtifacts.map((artifact) => artifact.id),
					)

					const listedFileIds = yield* listAllIds(listing, "file", workspaceId)
					const tenantFiles = yield* collectCursorPages((cursor) =>
						tenant.listFiles({
							workspace_id: workspaceId,
							include_internal: true,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const fileIds = unionIds(
						listedFileIds,
						tenantFiles.map((file) => file.id),
					)

					const listedMemoryStoreIds = yield* listAllIds(listing, "memory_store", workspaceId)
					const tenantMemoryStores = yield* collectCursorPages((cursor) =>
						tenant.listMemoryStoresV2({
							workspace_id: workspaceId,
							include_archived: true,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const memoryStoreIds = unionIds(
						listedMemoryStoreIds,
						tenantMemoryStores.map((store) => store.id),
					)

					const vaults = yield* collectVaultPages(tenant, workspaceId)
					const webhooks = yield* collectCursorPages((cursor) =>
						tenant.listWebhookEndpoints({
							workspace_id: workspaceId,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const budgets = yield* collectCursorPages((cursor) =>
						tenant.listWorkspaceBudgets({
							workspace_id: workspaceId,
							include_archived: true,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)
					const apiKeys = yield* collectCursorPages((cursor) =>
						tenants.directory.listNamedApiKeys({
							workspace_id: workspaceId,
							include_archived: true,
							order: "asc",
							limit: 200,
							...(cursor === undefined ? {} : { cursor }),
						}),
					)

					const fencedSessions: Array<FencedSession> = []
					for (const id of sessionIds) {
						const fenced = yield* fenceSession(SessionId.make(id), workspaceId)
						if (fenced !== null) {
							fencedSessions.push(fenced)
						}
						objectsPurged += 1
					}
					for (const id of mcpEventSubscriptionIds) {
						yield* mcpEventRunner.cancelSubscription(id).pipe(Effect.ignore)
						yield* tenant.eraseMcpEventSubscription(id).pipe(Effect.ignore)
						yield* tenants.directory.deleteMcpEventSubscriptionDirectory(id).pipe(Effect.ignore)
						objectsPurged += 1
					}

					const verifiedAutomationIds: Array<AutomationId> = []
					const automationRunIdsSet = new Set<string>(listedRunIds)
					const erasedFiringIds = new Set<string>(mcpEventFiringIds)
					for (const id of automationIds) {
						const autoStub = automationClient.forAutomation(id)
						const config = yield* autoStub.getConfig()
						if (config !== null && config.tenantId !== workspaceId) {
							continue
						}
						const autoId = AutomationId.make(id)
						verifiedAutomationIds.push(autoId)
						const details = yield* autoStub.getDetails()
						for (let runNum = 1; runNum <= details.runs_count; runNum += 1) {
							automationRunIdsSet.add(automationRunId(id, runNum))
						}
						const firings = yield* autoStub.listMcpEventFirings(undefined, 500)
						for (const firing of firings) {
							erasedFiringIds.add(firing.firing_id)
							if (firing.run_id !== null) {
								automationRunIdsSet.add(firing.run_id)
							}
							yield* autoStub.redactMcpEventFiring(firing.firing_id).pipe(Effect.ignore)
							yield* autoStub.eraseMcpEventFiring(firing.firing_id).pipe(Effect.ignore)
						}
						if (config !== null && config.status !== "archived") {
							yield* autoStub
								.upsertConfig({
									automationId: config.automationId,
									tenantId: config.tenantId,
									name: config.name,
									status: "archived",
									graphJson: config.graphJson,
									maxConcurrency: config.maxConcurrency,
									reuseKey: config.reuseKey,
									scheduleCron: config.scheduleCron,
								})
								.pipe(Effect.ignore)
						}
						objectsPurged += 1
					}
					objectsPurged += erasedFiringIds.size

					for (const id of agentIds) {
						const agent = yield* tenant.getAgentV2(id)
						if (agent !== null && agent.workspace_id === workspaceId) {
							yield* tenant.archiveAgentV2({ id }).pipe(Effect.ignore)
							yield* tenants.directory.deleteAgentDirectory(id).pipe(Effect.ignore)
						}
						objectsPurged += 1
					}
					for (const id of envIds) {
						const env = yield* tenant.getEnvironmentV2(id)
						if (env !== null && env.workspace_id === workspaceId) {
							yield* tenant.deleteEnvironmentV2(id).pipe(Effect.ignore)
							yield* tenants.directory.deleteEnvironmentDirectory(id).pipe(Effect.ignore)
						}
						objectsPurged += 1
					}
					const verifiedArtifactIds: Array<string> = []
					for (const id of artifactIds) {
						const artifact = yield* tenant.getArtifactV2(id)
						if (artifact === null || artifact.workspace_id === workspaceId) {
							if (artifact !== null) {
								yield* tenant.deleteArtifactV2(id).pipe(Effect.ignore)
								yield* tenants.directory.deleteArtifactDirectory(id).pipe(Effect.ignore)
							}
							verifiedArtifactIds.push(id)
						}
						objectsPurged += 1
					}
					const verifiedFileIds: Array<string> = []
					for (const id of fileIds) {
						const file = yield* tenant.getFile(id)
						if (file === null || file.workspace_id === workspaceId) {
							if (file !== null) {
								yield* tenant.deleteFile(id).pipe(Effect.ignore)
								yield* tenants.directory.deleteFileDirectory(id).pipe(Effect.ignore)
							}
							verifiedFileIds.push(id)
						}
						objectsPurged += 1
					}
					const memoryStoreLineages: Array<string> = []
					for (const id of memoryStoreIds) {
						const store = yield* tenant.getMemoryStoreV2(id)
						if (store !== null && store.workspace_id === workspaceId) {
							if (store.lineage_id !== "") {
								memoryStoreLineages.push(store.lineage_id)
							}
							yield* tenant.deleteMemoryStoreV2(id).pipe(Effect.ignore)
							yield* tenants.directory.deleteMemoryStoreDirectory(id).pipe(Effect.ignore)
						}
						objectsPurged += 1
					}
					for (const vault of vaults) {
						yield* tenant
							.deleteVault({ id: vault.id, workspace_id: workspaceId })
							.pipe(Effect.ignore)
						if (vaultSettler !== undefined) {
							yield* vaultSettler.settleSeal(tenant, vault.id).pipe(Effect.ignore)
						}
						objectsPurged += 1
					}
					for (const wh of webhooks) {
						yield* tenant.deleteWebhookEndpoint(wh.id, workspaceId).pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const budget of budgets) {
						yield* tenant.archiveWorkspaceBudget(budget.id, workspaceId).pipe(Effect.ignore)
						objectsPurged += 1
					}
					for (const key of apiKeys) {
						yield* tenants.directory.archiveNamedApiKey(key.id).pipe(Effect.ignore)
						objectsPurged += 1
					}

					yield* tenant.advanceErasureJobStage({
						id: erasureJobId,
						stage: "purging_storage",
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					})

					for (const fenced of fencedSessions) {
						if (harness !== undefined) {
							yield* harness.eraseSession({
								session_id: fenced.sessionId,
								generation: fenced.generation,
							})
						}
						if (automationExecutor !== undefined) {
							yield* automationExecutor.closeAndArchiveSessionAutomations(
								fenced.sessionId,
								workspaceId,
							)
						}
					}
					for (const autoId of verifiedAutomationIds) {
						const discoveredRuns = yield* eraseAutomationStorage({
							workspaceId,
							automationId: autoId,
						})
						for (const runId of discoveredRuns) {
							automationRunIdsSet.add(runId)
						}
						storagePurged += 1
					}
					const durableTargets: DurableErasureTargets = {
						tenantId: workspaceId,
						sessions: fencedSessions.map((fenced) => ({
							sessionId: fenced.sessionId,
							lineageId: fenced.lineageId,
							refName: fenced.refName,
							harnessHomeRef: fenced.harnessHomeRef,
						})),
						automationIds: verifiedAutomationIds,
						automationRunIds: [...automationRunIdsSet],
					}
					yield* Effect.tryPromise({
						try: () => runDurableErasure(durableTargets, makeDurablePorts(workspaceId, runPromise)),
						catch: (cause) => new DurableErasureFailed({ cause }),
					})
					storagePurged += fencedSessions.length
					for (const id of mcpEventSubscriptionIds) {
						yield* mcpEventRunner.cancelSubscription(id).pipe(Effect.ignore)
						yield* tenant.eraseMcpEventSubscription(id).pipe(Effect.ignore)
						storagePurged += 1
					}
					if (repoClient !== undefined) {
						for (const lineageId of memoryStoreLineages) {
							yield* repoClient.forLineage(lineageId).deleteRefsAndGc(["refs/heads/main"])
							storagePurged += 1
						}
					}
					for (const id of verifiedArtifactIds) {
						yield* artifactStore.purge(id)
						storagePurged += 1
					}
					for (const id of verifiedFileIds) {
						yield* fileStore.purge(id)
						storagePurged += 1
					}

					yield* tenant.advanceErasureJobStage({
						id: erasureJobId,
						stage: "purging_index",
						objects_purged: objectsPurged,
						storage_purged: storagePurged,
						index_purged: indexPurged,
					})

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
						...verifiedAutomationIds.map((id): ListingChange => ({
							kind: "automation",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...[...automationRunIdsSet].map((id): ListingChange => ({
							kind: "deployment_run",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...verifiedArtifactIds.map((id): ListingChange => ({
							kind: "artifact",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...verifiedFileIds.map((id): ListingChange => ({
							kind: "file",
							id,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: null,
							status: DELETED,
						})),
						...memoryStoreIds.map((id): ListingChange => ({
							kind: "memory_store",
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
						...[...erasedFiringIds].map((id): ListingChange => ({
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

					yield* tenants.directory.completeWorkspaceErasure(workspaceId).pipe(Effect.ignore)
				}

				yield* tenant.completeErasureJob({
					id: erasureJobId,
					objects_purged: objectsPurged,
					storage_purged: storagePurged,
					index_purged: indexPurged,
				})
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
					return tenant.markErasureJobBlocked({ id: erasureJobId, reason }).pipe(Effect.ignore)
				}),
			)
			return yield* tenant.getErasureJob(erasureJobId)
		})
})

export const executeErasureJob = (workspaceId: WorkspaceId, erasureJobId: string) =>
	Effect.flatMap(makeErasureExecutor, (run) => run(workspaceId, erasureJobId))
