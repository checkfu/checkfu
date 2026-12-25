import * as Cloudflare from "@alchemy.run/cloudflare"
import { DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS } from "@checkfu/sdk/Limits"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { isObjectUpdating, orDieObjectUpdating, placedStub, placement } from "../Placement.ts"
import type { TenantRpcRole } from "../Sqlite/TurnTelemetry.ts"
import { readTurnTelemetryReporter, traceRpcEffect } from "../Sqlite/TurnTelemetry.ts"
import type { TenantObjectShape } from "./Tenant.do.ts"
import type { TenantWorkspaceRecord } from "./TenantControlPlaneStore.ts"
import { sha256Hex } from "../Sha256Hex.ts"
import type {
	TenantAgentRecord,
	TenantArtifactRecord,
	TenantCredentialRecord,
	TenantEnvironmentRecord,
	TenantFileRecord,
	TenantMcpEventAuthorizeResult,
	TenantMcpEventSubscriptionRecord,
	TenantMemoryStoreRecord,
	TenantStore,
	TenantVaultRecord,
	TenantWebhookEndpointRecord,
	TenantWebhookOutcomeKind,
} from "./TenantStore.ts"
import { TenantDO, TenantWorker } from "./TenantWorkerDef.ts"

/** Typed RPC stub for interacting with a single `TenantDO` instance. */
export type TenantStub = TenantObjectShape

/** A file is deleted from the moment its lifetime ends, also before the tenant's alarm has run. */
const fileAt = (file: TenantFileRecord, nowMs: number): TenantFileRecord =>
	file.status === "ready" && file.expires_at !== null && file.expires_at <= nowMs
		? { ...file, status: "deleted" }
		: file

const untilExpired = (file: TenantFileRecord | null) =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => (file === null ? null : fileAt(file, nowMs)))

const eachUntilExpired = (files: ReadonlyArray<TenantFileRecord>) =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => files.map((file) => fileAt(file, nowMs)))

/** The files the workspace has of those asked for, by id, in one call. */
export const readFiles = (
	tenant: TenantStub,
	ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, TenantFileRecord>> => {
	if (ids.length === 0) {
		return Effect.succeed(new Map())
	}
	const asked = [...new Set(ids)]
	return tenant.getFiles(asked).pipe(
		// A workspace object still on the previous release reads one file at a time.
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect)
				? Effect.map(
						Effect.forEach(asked, (id) => tenant.getFile(id), { concurrency: 8 }),
						(files) => files.flatMap((file) => (file === null ? [] : [file])),
					)
				: Effect.die(defect),
		),
		Effect.map((files) => new Map(files.map((file) => [file.id, file]))),
	)
}

/** Service interface for resolving per-tenant `TenantDO` stubs and cross-workspace directory lookups. */
export interface TenantClientService {
	readonly forTenant: (tenantId: string) => TenantStub
	readonly directory: TenantStub
	readonly getWebhookById: (webhookId: string) => Effect.Effect<TenantWebhookEndpointRecord | null>
	readonly recordWebhookOutcomeById: (input: {
		readonly id: string
		readonly outcome_id: string
		readonly definition_revision: number
		readonly outcome: TenantWebhookOutcomeKind
		readonly observed_at: number
	}) => Effect.Effect<TenantWebhookEndpointRecord | null>
	readonly resolveVaultWorkspace: (vaultId: string) => Effect.Effect<string>
	readonly getVaultById: (vaultId: string) => Effect.Effect<TenantVaultRecord | null>
	readonly getCredentialByVaultId: (
		vaultId: string,
		credentialId: string,
	) => Effect.Effect<TenantCredentialRecord | null>
	readonly resolveMcpEventSubscriptionWorkspace: (subscriptionId: string) => Effect.Effect<string>
	readonly getMcpEventSubscriptionById: (
		subscriptionId: string,
	) => Effect.Effect<TenantMcpEventSubscriptionRecord | null>
	readonly authorizeMcpEventDeliveryById: (input: {
		readonly subscription_id: string
		readonly vault_id: string
		readonly credential_id: string
		readonly credential_revision: string
		readonly remote_id: string
		readonly event: string
		readonly event_id: string
		readonly delivery_digest: string
	}) => Effect.Effect<TenantMcpEventAuthorizeResult>
	readonly resolveFileWorkspace: (fileId: string) => Effect.Effect<string>
	readonly getFileById: (fileId: string) => Effect.Effect<TenantFileRecord | null>
	readonly resolveEnvironmentWorkspace: (environmentId: string) => Effect.Effect<string>
	readonly getEnvironmentById: (
		environmentId: string,
	) => Effect.Effect<TenantEnvironmentRecord | null>
	readonly resolveAgentWorkspace: (agentId: string) => Effect.Effect<string>
	readonly getAgentById: (agentId: string) => Effect.Effect<TenantAgentRecord | null>
	readonly resolveArtifactWorkspace: (artifactId: string) => Effect.Effect<string>
	readonly getArtifactById: (artifactId: string) => Effect.Effect<TenantArtifactRecord | null>
	readonly resolveMemoryStoreWorkspace: (storeId: string) => Effect.Effect<string>
	readonly getMemoryStoreById: (storeId: string) => Effect.Effect<TenantMemoryStoreRecord | null>
	readonly resolveSessionWorkspace: (sessionId: string) => Effect.Effect<string>
	readonly resolveAutomationWorkspace: (automationId: string) => Effect.Effect<string>
	/**
	 * Whether the workspace starts no new work: the operator paused it or it is being deleted. Every
	 * start of a turn, run, or machine asks this first. A failed read fails the caller, so nothing
	 * starts on an unknown answer.
	 */
	readonly workspacePaused: (workspaceId: string) => Effect.Effect<boolean>
	/**
	 * What a turn start needs from the workspace in one read: whether new work is paused and how
	 * many sessions may run at once. A failed read fails the caller, like `workspacePaused`.
	 */
	readonly workspaceAdmission: (workspaceId: string) => Effect.Effect<TenantWorkspaceAdmission>
}

/** A workspace's admission state as read on the turn path. */
export interface TenantWorkspaceAdmission {
	readonly paused: boolean
	readonly max_running_sessions: number
	readonly queue_when_full: boolean
	/** Settled turns a session keeps inline before older ones move to the archive; null keeps all. */
	readonly event_archive_after_turns: number | null
}

/** Effect service tag for accessing `TenantDO` stubs and directory lookups. */
export class TenantClient extends Context.Service<TenantClient, TenantClientService>()(
	"@checkfu/api/TenantClient",
) {}

const startsNoWork = (workspace: TenantWorkspaceRecord | null): boolean =>
	workspace !== null &&
	(workspace.paused || workspace.status === "erasing" || workspace.status === "erased")

const makeClientService = (
	stub: (tenantId: string, role: TenantRpcRole) => TenantStub,
): TenantClientService => {
	const forTenant = (tenantId: string) => stub(tenantId, "tenant")
	const directory = stub(DEFAULT_WORKSPACE_ID, "directory")
	const resolveWebhookWorkspace = (webhookId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupWebhookWorkspace(webhookId), (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const resolveVaultWorkspace = (vaultId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupVaultWorkspace(vaultId), (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const resolveMcpEventSubscriptionWorkspace = (subscriptionId: string): Effect.Effect<string> =>
		Effect.map(
			directory.lookupMcpEventSubscriptionWorkspace(subscriptionId),
			(ws) => ws ?? DEFAULT_WORKSPACE_ID,
		)
	const resolveFileWorkspace = (fileId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupFileWorkspace(fileId), (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const resolveEnvironmentWorkspace = (environmentId: string): Effect.Effect<string> =>
		Effect.map(
			directory.lookupEnvironmentWorkspace(environmentId),
			(ws) => ws ?? DEFAULT_WORKSPACE_ID,
		)
	const resolveAgentWorkspace = (agentId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupAgentWorkspace(agentId), (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const resolveArtifactWorkspace = (artifactId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupArtifactWorkspace(artifactId), (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const resolveMemoryStoreWorkspace = (storeId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupMemoryStoreWorkspace(storeId), (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const resolveSessionWorkspace = (sessionId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupSessionDirectory(sessionId), (row) =>
			row === null ? DEFAULT_WORKSPACE_ID : row.workspace_id,
		)
	const resolveAutomationWorkspace = (automationId: string): Effect.Effect<string> =>
		Effect.map(
			directory.lookupAutomationWorkspace(automationId),
			(ws) => ws ?? DEFAULT_WORKSPACE_ID,
		)
	return {
		forTenant,
		directory,
		workspacePaused: (workspaceId) => Effect.map(directory.getWorkspace(workspaceId), startsNoWork),
		workspaceAdmission: (workspaceId) =>
			Effect.map(directory.getWorkspace(workspaceId), (workspace) => ({
				paused: startsNoWork(workspace),
				max_running_sessions:
					workspace?.max_running_sessions ?? DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS,
				queue_when_full: workspace?.queue_when_full === true,
				event_archive_after_turns: workspace?.event_archive_after_turns ?? null,
			})),
		getWebhookById: (webhookId) =>
			Effect.flatMap(resolveWebhookWorkspace(webhookId), (workspaceId) =>
				forTenant(workspaceId).getWebhookEndpoint(webhookId),
			),
		recordWebhookOutcomeById: (input) =>
			Effect.flatMap(resolveWebhookWorkspace(input.id), (workspaceId) =>
				forTenant(workspaceId).recordWebhookOutcome(input),
			),
		resolveVaultWorkspace,
		getVaultById: (vaultId) =>
			Effect.flatMap(resolveVaultWorkspace(vaultId), (workspaceId) =>
				forTenant(workspaceId).getVault(vaultId),
			),
		getCredentialByVaultId: (vaultId, credentialId) =>
			Effect.flatMap(resolveVaultWorkspace(vaultId), (workspaceId) =>
				forTenant(workspaceId).getCredential(credentialId),
			),
		resolveMcpEventSubscriptionWorkspace,
		getMcpEventSubscriptionById: (subscriptionId) =>
			Effect.flatMap(resolveMcpEventSubscriptionWorkspace(subscriptionId), (workspaceId) =>
				forTenant(workspaceId).getMcpEventSubscription(subscriptionId),
			),
		authorizeMcpEventDeliveryById: (input) =>
			Effect.flatMap(resolveMcpEventSubscriptionWorkspace(input.subscription_id), (workspaceId) =>
				forTenant(workspaceId).authorizeMcpEventDelivery(input),
			),
		resolveFileWorkspace,
		getFileById: (fileId) =>
			Effect.flatMap(resolveFileWorkspace(fileId), (workspaceId) =>
				forTenant(workspaceId).getFile(fileId),
			),
		resolveEnvironmentWorkspace,
		getEnvironmentById: (environmentId) =>
			Effect.flatMap(resolveEnvironmentWorkspace(environmentId), (workspaceId) =>
				forTenant(workspaceId).getEnvironmentV2(environmentId),
			),
		resolveAgentWorkspace,
		getAgentById: (agentId) =>
			Effect.flatMap(resolveAgentWorkspace(agentId), (workspaceId) =>
				forTenant(workspaceId).getAgentV2(agentId),
			),
		resolveArtifactWorkspace,
		getArtifactById: (artifactId) =>
			Effect.flatMap(resolveArtifactWorkspace(artifactId), (workspaceId) =>
				forTenant(workspaceId).getArtifactV2(artifactId),
			),
		resolveMemoryStoreWorkspace,
		getMemoryStoreById: (storeId) =>
			Effect.flatMap(resolveMemoryStoreWorkspace(storeId), (workspaceId) =>
				forTenant(workspaceId).getMemoryStoreV2(storeId),
			),
		resolveSessionWorkspace,
		resolveAutomationWorkspace,
	}
}

const makeTenantClientLayer = <E, R>(
	resolveNamespace: Effect.Effect<Effect.Success<typeof TenantDO>, E, R>,
) =>
	Layer.effect(
		TenantClient,
		Effect.gen(function* () {
			const namespace = yield* resolveNamespace
			const where = yield* Effect.orDie(placement)
			const runtime = yield* Cloudflare.Worker
			const telemetry = yield* readTurnTelemetryReporter
			const stubs = placedStub(namespace, where)
			const run = <A, E2>(effect: Effect.Effect<A, E2, RuntimeContext>): Effect.Effect<A> =>
				orDieObjectUpdating(Effect.provideService(effect, RuntimeContext, runtime))

			const stubFor = (tenantId: string, role: TenantRpcRole): TenantStub => {
				const call = <A, E>(
					method: keyof TenantStub & string,
					fn: (stub: ReturnType<typeof stubs>) => Effect.Effect<A, E, RuntimeContext>,
				): Effect.Effect<A> =>
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"TenantDO",
						method,
						Effect.suspend(() => run(fn(stubs(tenantId)))),
						role,
					)
				return {
					verifyApiKey: (rawKey) => call("verifyApiKey", (s) => s.verifyApiKey(rawKey)),
					cutSessionTokens: (sessionId, notBefore) =>
						call("cutSessionTokens", (s) => s.cutSessionTokens(sessionId, notBefore)),
					sessionTokensNotBefore: (sessionId) =>
						call("sessionTokensNotBefore", (s) => s.sessionTokensNotBefore(sessionId)),
					createApiKey: (input) => call("createApiKey", (s) => s.createApiKey(input)),
					revokeApiKey: (id) => call("revokeApiKey", (s) => s.revokeApiKey(id)),
					editingPlatform: (...args) => call("editingPlatform", (s) => s.editingPlatform(...args)),
					indexPlatform: (...args) => call("indexPlatform", (s) => s.indexPlatform(...args)),
					platformPage: (...args) => call("platformPage", (s) => s.platformPage(...args)),
					recordListingRows: (rows, mounts) =>
						call("recordListingRows", (s) => s.recordListingRows(rows, mounts)),
					pageListingRows: (filter, after, limit) =>
						call("pageListingRows", (s) => s.pageListingRows(filter, after, limit)),
					getListingRow: (kind, id, wsId) =>
						call("getListingRow", (s) => s.getListingRow(kind, id, wsId)),
					getListingAgentId: (id, wsId) =>
						call("getListingAgentId", (s) => s.getListingAgentId(id, wsId)),
					insertAuditChainRow: (row) =>
						call("insertAuditChainRow", (s) => s.insertAuditChainRow(row)),
					listAuditChainRows: (wsId, options) =>
						call("listAuditChainRows", (s) => s.listAuditChainRows(wsId, options)),
					listAuditChainRowsChronological: (wsId, options) =>
						call("listAuditChainRowsChronological", (s) =>
							s.listAuditChainRowsChronological(wsId, options),
						),
					recordUsageSettlement: (entry) =>
						call("recordUsageSettlement", (s) => s.recordUsageSettlement(entry)),
					recordTimeUsage: (entry) => call("recordTimeUsage", (s) => s.recordTimeUsage(entry)),
					recordRunIndex: (row) => call("recordRunIndex", (s) => s.recordRunIndex(row)),
					claimRun: (input) => call("claimRun", (s) => s.claimRun(input)),
					keyedRun: (keyHash) => call("keyedRun", (s) => s.keyedRun(keyHash)),
					keepRunAnswer: (input) => call("keepRunAnswer", (s) => s.keepRunAnswer(input)),
					releaseRun: (input) => call("releaseRun", (s) => s.releaseRun(input)),
					listFailureIssues: (filter, after, limit) =>
						call("listFailureIssues", (s) => s.listFailureIssues(filter, after, limit)),
					getFailureIssue: (workspaceId, id) =>
						call("getFailureIssue", (s) => s.getFailureIssue(workspaceId, id)),
					updateFailureIssue: (workspaceId, id, change) =>
						call("updateFailureIssue", (s) => s.updateFailureIssue(workspaceId, id, change)),
					createExporter: (...args) => call("createExporter", (s) => s.createExporter(...args)),
					listExporters: (...args) => call("listExporters", (s) => s.listExporters(...args)),
					resealExporter: (...args) => call("resealExporter", (s) => s.resealExporter(...args)),
					deleteExporter: (...args) => call("deleteExporter", (s) => s.deleteExporter(...args)),
					recordExport: (...args) => call("recordExport", (s) => s.recordExport(...args)),
					membership: (...args) => call("membership", (s) => s.membership(...args)),
					changeMembership: (...args) =>
						call("changeMembership", (s) => s.changeMembership(...args)),
					activeMember: (...args) => call("activeMember", (s) => s.activeMember(...args)),
					openDashboard: (...args) => call("openDashboard", (s) => s.openDashboard(...args)),
					getDashboard: (...args) => call("getDashboard", (s) => s.getDashboard(...args)),
					listDashboards: (...args) => call("listDashboards", (s) => s.listDashboards(...args)),
					revokeDashboard: (...args) => call("revokeDashboard", (s) => s.revokeDashboard(...args)),
					createInvite: (...args) => call("createInvite", (s) => s.createInvite(...args)),
					listInvites: (...args) => call("listInvites", (s) => s.listInvites(...args)),
					revokeInvite: (...args) => call("revokeInvite", (s) => s.revokeInvite(...args)),
					acceptInvite: (...args) => call("acceptInvite", (s) => s.acceptInvite(...args)),
					planExperiment: (...args) => call("planExperiment", (s) => s.planExperiment(...args)),
					getExperiment: (...args) => call("getExperiment", (s) => s.getExperiment(...args)),
					finishExperiment: (...args) =>
						call("finishExperiment", (s) => s.finishExperiment(...args)),
					recordExperimentSession: (...args) =>
						call("recordExperimentSession", (s) => s.recordExperimentSession(...args)),
					experimentGoals: (...args) => call("experimentGoals", (s) => s.experimentGoals(...args)),
					agentProfiles: (...args) => call("agentProfiles", (s) => s.agentProfiles(...args)),
					saveAgentProfile: (...args) =>
						call("saveAgentProfile", (s) => s.saveAgentProfile(...args)),
					oauthGrant: (...args) => call("oauthGrant", (s) => s.oauthGrant(...args)),
					createGoal: (...args) => call("createGoal", (s) => s.createGoal(...args)),
					listGoals: (...args) => call("listGoals", (s) => s.listGoals(...args)),
					deleteGoal: (...args) => call("deleteGoal", (s) => s.deleteGoal(...args)),
					goalRate: (...args) => call("goalRate", (s) => s.goalRate(...args)),
					writeHistoryStore: (...args) =>
						call("writeHistoryStore", (s) => s.writeHistoryStore(...args)),
					getHistoryStore: (...args) => call("getHistoryStore", (s) => s.getHistoryStore(...args)),
					listPeople: (...args) => call("listPeople", (s) => s.listPeople(...args)),
					listRunIndex: (filter, after, limit) =>
						call("listRunIndex", (s) => s.listRunIndex(filter, after, limit)),
					groupRunIndex: (filter, groupBy) =>
						call("groupRunIndex", (s) => s.groupRunIndex(filter, groupBy)),
					listUsageLedgerRows: (filter, options) =>
						call("listUsageLedgerRows", (s) => s.listUsageLedgerRows(filter, options)),
					aggregateUsageLedgerSeries: (filter, granularity) =>
						call("aggregateUsageLedgerSeries", (s) =>
							s.aggregateUsageLedgerSeries(filter, granularity),
						),
					eraseWorkspaceRecords: (wsId) =>
						call("eraseWorkspaceRecords", (s) => s.eraseWorkspaceRecords(wsId)),
					getWorkspace: (id) => call("getWorkspace", (s) => s.getWorkspace(id)),
					ensureDefaultWorkspace: () =>
						call("ensureDefaultWorkspace", (s) => s.ensureDefaultWorkspace()),
					createWorkspace: (input) => call("createWorkspace", (s) => s.createWorkspace(input)),
					updateWorkspace: (input) => call("updateWorkspace", (s) => s.updateWorkspace(input)),
					archiveWorkspace: (id) => call("archiveWorkspace", (s) => s.archiveWorkspace(id)),
					restoreWorkspace: (id) => call("restoreWorkspace", (s) => s.restoreWorkspace(id)),
					beginWorkspaceStop: (id) => call("beginWorkspaceStop", (s) => s.beginWorkspaceStop(id)),
					completeWorkspaceStop: (id, requestedAt) =>
						call("completeWorkspaceStop", (s) => s.completeWorkspaceStop(id, requestedAt)),
					beginWorkspaceErasure: (id, allowDefault) =>
						call("beginWorkspaceErasure", (s) => s.beginWorkspaceErasure(id, allowDefault)),
					completeWorkspaceErasure: (id) =>
						call("completeWorkspaceErasure", (s) => s.completeWorkspaceErasure(id)),
					listWorkspaces: (options) => call("listWorkspaces", (s) => s.listWorkspaces(options)),
					createNamedApiKey: (input) =>
						call("createNamedApiKey", (s) => s.createNamedApiKey(input)),
					getNamedApiKey: (id) => call("getNamedApiKey", (s) => s.getNamedApiKey(id)),
					getNamedApiKeyByHash: (hash) =>
						call("getNamedApiKeyByHash", (s) => s.getNamedApiKeyByHash(hash)),
					recordNamedApiKeyUse: (id) =>
						call("recordNamedApiKeyUse", (s) => s.recordNamedApiKeyUse(id)),
					archiveNamedApiKey: (id) => call("archiveNamedApiKey", (s) => s.archiveNamedApiKey(id)),
					listNamedApiKeys: (options) =>
						call("listNamedApiKeys", (s) => s.listNamedApiKeys(options)),
					getAuditChainHead: (wsId) => call("getAuditChainHead", (s) => s.getAuditChainHead(wsId)),
					appendAuditChainRecord: (input) =>
						call("appendAuditChainRecord", (s) => s.appendAuditChainRecord(input)),
					getWorkspaceBudget: (id) => call("getWorkspaceBudget", (s) => s.getWorkspaceBudget(id)),
					createWorkspaceBudget: (input) =>
						call("createWorkspaceBudget", (s) => s.createWorkspaceBudget(input)),
					updateWorkspaceBudget: (input) =>
						call("updateWorkspaceBudget", (s) => s.updateWorkspaceBudget(input)),
					pauseWorkspaceBudget: (id, wsId) =>
						call("pauseWorkspaceBudget", (s) => s.pauseWorkspaceBudget(id, wsId)),
					resumeWorkspaceBudget: (id, wsId) =>
						call("resumeWorkspaceBudget", (s) => s.resumeWorkspaceBudget(id, wsId)),
					archiveWorkspaceBudget: (id, wsId) =>
						call("archiveWorkspaceBudget", (s) => s.archiveWorkspaceBudget(id, wsId)),
					listWorkspaceBudgets: (options) =>
						call("listWorkspaceBudgets", (s) => s.listWorkspaceBudgets(options)),
					workspaceBudgetAdmission: (input) =>
						call("workspaceBudgetAdmission", (s) => s.workspaceBudgetAdmission(input)),
					blockingWorkspaceBudget: (input) =>
						call("blockingWorkspaceBudget", (s) => s.blockingWorkspaceBudget(input)),
					isRunawayOverWorkspaceBudget: (input) =>
						call("isRunawayOverWorkspaceBudget", (s) => s.isRunawayOverWorkspaceBudget(input)),
					settleWorkspaceBudgets: (input) =>
						call("settleWorkspaceBudgets", (s) => s.settleWorkspaceBudgets(input)),
					readTurnContext: (input) => call("readTurnContext", (s) => s.readTurnContext(input)),
					releaseRunningClaim: (input) =>
						call("releaseRunningClaim", (s) => s.releaseRunningClaim(input)),
					admissionPlace: (sessionId) => call("admissionPlace", (s) => s.admissionPlace(sessionId)),
					leaveAdmissionQueue: (sessionId) =>
						call("leaveAdmissionQueue", (s) => s.leaveAdmissionQueue(sessionId)),
					createEvalSet: (...args) => call("createEvalSet", (s) => s.createEvalSet(...args)),
					getEvalSet: (...args) => call("getEvalSet", (s) => s.getEvalSet(...args)),
					updateEvalSet: (...args) => call("updateEvalSet", (s) => s.updateEvalSet(...args)),
					deleteEvalSet: (...args) => call("deleteEvalSet", (s) => s.deleteEvalSet(...args)),
					listEvalSets: (...args) => call("listEvalSets", (s) => s.listEvalSets(...args)),
					listEvalRuns: (...args) => call("listEvalRuns", (s) => s.listEvalRuns(...args)),
					claimedEvalRun: (...args) => call("claimedEvalRun", (s) => s.claimedEvalRun(...args)),
					createEvalRun: (...args) => call("createEvalRun", (s) => s.createEvalRun(...args)),
					getEvalRun: (...args) => call("getEvalRun", (s) => s.getEvalRun(...args)),
					completeEvalRun: (...args) => call("completeEvalRun", (s) => s.completeEvalRun(...args)),
					keepEvalCaseGrades: (...args) =>
						call("keepEvalCaseGrades", (s) => s.keepEvalCaseGrades(...args)),
					registerWebhookDirectory: (webhookId, wsId) =>
						call("registerWebhookDirectory", (s) => s.registerWebhookDirectory(webhookId, wsId)),
					lookupWebhookWorkspace: (webhookId) =>
						call("lookupWebhookWorkspace", (s) => s.lookupWebhookWorkspace(webhookId)),
					getWebhookEndpoint: (id) => call("getWebhookEndpoint", (s) => s.getWebhookEndpoint(id)),
					createWebhookEndpoint: (input) =>
						call("createWebhookEndpoint", (s) => s.createWebhookEndpoint(input)),
					updateWebhookEndpoint: (input) =>
						call("updateWebhookEndpoint", (s) => s.updateWebhookEndpoint(input)),
					pauseWebhookEndpoint: (id, wsId, nowMs) =>
						call("pauseWebhookEndpoint", (s) => s.pauseWebhookEndpoint(id, wsId, nowMs)),
					resumeWebhookEndpoint: (id, wsId, nowMs) =>
						call("resumeWebhookEndpoint", (s) => s.resumeWebhookEndpoint(id, wsId, nowMs)),
					rotateWebhookSecret: (input) =>
						call("rotateWebhookSecret", (s) => s.rotateWebhookSecret(input)),
					expirePreviousWebhookSecret: (id, forRev) =>
						call("expirePreviousWebhookSecret", (s) => s.expirePreviousWebhookSecret(id, forRev)),
					recordWebhookOutcome: (input) =>
						call("recordWebhookOutcome", (s) => s.recordWebhookOutcome(input)),
					deleteWebhookEndpoint: (id, wsId) =>
						call("deleteWebhookEndpoint", (s) => s.deleteWebhookEndpoint(id, wsId)),
					listWebhookEndpoints: (options) =>
						call("listWebhookEndpoints", (s) => s.listWebhookEndpoints(options)),
					getWebhookSubscriptionAt: (webhookId, occurredAt) =>
						call("getWebhookSubscriptionAt", (s) =>
							s.getWebhookSubscriptionAt(webhookId, occurredAt),
						),
					listWebhookSubscriptionHistory: (webhookId) =>
						call("listWebhookSubscriptionHistory", (s) =>
							s.listWebhookSubscriptionHistory(webhookId),
						),
					registerVaultDirectory: (vaultId, wsId) =>
						call("registerVaultDirectory", (s) => s.registerVaultDirectory(vaultId, wsId)),
					lookupVaultWorkspace: (vaultId) =>
						call("lookupVaultWorkspace", (s) => s.lookupVaultWorkspace(vaultId)),
					registerMcpEventSubscriptionDirectory: (subId, wsId) =>
						call("registerMcpEventSubscriptionDirectory", (s) =>
							s.registerMcpEventSubscriptionDirectory(subId, wsId),
						),
					lookupMcpEventSubscriptionWorkspace: (subId) =>
						call("lookupMcpEventSubscriptionWorkspace", (s) =>
							s.lookupMcpEventSubscriptionWorkspace(subId),
						),
					deleteMcpEventSubscriptionDirectory: (subId) =>
						call("deleteMcpEventSubscriptionDirectory", (s) =>
							s.deleteMcpEventSubscriptionDirectory(subId),
						),
					getVault: (id) => call("getVault", (s) => s.getVault(id)),
					createVault: (input) => call("createVault", (s) => s.createVault(input)),
					updateVault: (input) => call("updateVault", (s) => s.updateVault(input)),
					archiveVault: (input) => call("archiveVault", (s) => s.archiveVault(input)),
					deleteVault: (input) => call("deleteVault", (s) => s.deleteVault(input)),
					confirmVaultSealed: (id) => call("confirmVaultSealed", (s) => s.confirmVaultSealed(id)),
					listVaults: (options) => call("listVaults", (s) => s.listVaults(options)),
					listPendingVaultSeals: () =>
						call("listPendingVaultSeals", (s) => s.listPendingVaultSeals()),
					getCredential: (id) => call("getCredential", (s) => s.getCredential(id)),
					getActiveCredentialByUrlClaim: (urlClaim) =>
						call("getActiveCredentialByUrlClaim", (s) => s.getActiveCredentialByUrlClaim(urlClaim)),
					listActiveCredentialsInVault: (vaultId) =>
						call("listActiveCredentialsInVault", (s) => s.listActiveCredentialsInVault(vaultId)),
					createCredential: (input) => call("createCredential", (s) => s.createCredential(input)),
					confirmCredentialStored: (input) =>
						call("confirmCredentialStored", (s) => s.confirmCredentialStored(input)),
					rotateCredential: (input) => call("rotateCredential", (s) => s.rotateCredential(input)),
					updateCredential: (input) => call("updateCredential", (s) => s.updateCredential(input)),
					archiveCredential: (input) =>
						call("archiveCredential", (s) => s.archiveCredential(input)),
					deleteCredential: (input) => call("deleteCredential", (s) => s.deleteCredential(input)),
					confirmCredentialErased: (input) =>
						call("confirmCredentialErased", (s) => s.confirmCredentialErased(input)),
					listCredentials: (options) => call("listCredentials", (s) => s.listCredentials(options)),
					listPendingCredentialErasures: () =>
						call("listPendingCredentialErasures", (s) => s.listPendingCredentialErasures()),
					getMcpEventSubscription: (id) =>
						call("getMcpEventSubscription", (s) => s.getMcpEventSubscription(id)),
					configureMcpEventSubscription: (input) =>
						call("configureMcpEventSubscription", (s) => s.configureMcpEventSubscription(input)),
					listMcpEventSubscriptions: (options) =>
						call("listMcpEventSubscriptions", (s) => s.listMcpEventSubscriptions(options)),
					claimMcpEventLease: (input) =>
						call("claimMcpEventLease", (s) => s.claimMcpEventLease(input)),
					settleMcpEventLease: (input) =>
						call("settleMcpEventLease", (s) => s.settleMcpEventLease(input)),
					expireMcpEventLease: (input) =>
						call("expireMcpEventLease", (s) => s.expireMcpEventLease(input)),
					revokeMcpEventSubscription: (id) =>
						call("revokeMcpEventSubscription", (s) => s.revokeMcpEventSubscription(id)),
					claimMcpEventCleanup: (input) =>
						call("claimMcpEventCleanup", (s) => s.claimMcpEventCleanup(input)),
					settleMcpEventCleanup: (input) =>
						call("settleMcpEventCleanup", (s) => s.settleMcpEventCleanup(input)),
					expireMcpEventCleanup: (input) =>
						call("expireMcpEventCleanup", (s) => s.expireMcpEventCleanup(input)),
					authorizeMcpEventDelivery: (input) =>
						call("authorizeMcpEventDelivery", (s) => s.authorizeMcpEventDelivery(input)),
					eraseMcpEventSubscription: (id) =>
						call("eraseMcpEventSubscription", (s) => s.eraseMcpEventSubscription(id)),
					registerFileDirectory: (fileId, wsId) =>
						call("registerFileDirectory", (s) => s.registerFileDirectory(fileId, wsId)),
					lookupFileWorkspace: (fileId) =>
						call("lookupFileWorkspace", (s) => s.lookupFileWorkspace(fileId)),
					deleteFileDirectory: (fileId) =>
						call("deleteFileDirectory", (s) => s.deleteFileDirectory(fileId)),
					registerEnvironmentDirectory: (envId, wsId) =>
						call("registerEnvironmentDirectory", (s) =>
							s.registerEnvironmentDirectory(envId, wsId),
						),
					lookupEnvironmentWorkspace: (envId) =>
						call("lookupEnvironmentWorkspace", (s) => s.lookupEnvironmentWorkspace(envId)),
					deleteEnvironmentDirectory: (envId) =>
						call("deleteEnvironmentDirectory", (s) => s.deleteEnvironmentDirectory(envId)),
					registerAgentDirectory: (agentId, wsId) =>
						call("registerAgentDirectory", (s) => s.registerAgentDirectory(agentId, wsId)),
					lookupAgentWorkspace: (agentId) =>
						call("lookupAgentWorkspace", (s) => s.lookupAgentWorkspace(agentId)),
					deleteAgentDirectory: (agentId) =>
						call("deleteAgentDirectory", (s) => s.deleteAgentDirectory(agentId)),
					registerArtifactDirectory: (artifactId, wsId) =>
						call("registerArtifactDirectory", (s) => s.registerArtifactDirectory(artifactId, wsId)),
					lookupArtifactWorkspace: (artifactId) =>
						call("lookupArtifactWorkspace", (s) => s.lookupArtifactWorkspace(artifactId)),
					deleteArtifactDirectory: (artifactId) =>
						call("deleteArtifactDirectory", (s) => s.deleteArtifactDirectory(artifactId)),
					registerMemoryStoreDirectory: (storeId, wsId) =>
						call("registerMemoryStoreDirectory", (s) =>
							s.registerMemoryStoreDirectory(storeId, wsId),
						),
					lookupMemoryStoreWorkspace: (storeId) =>
						call("lookupMemoryStoreWorkspace", (s) => s.lookupMemoryStoreWorkspace(storeId)),
					deleteMemoryStoreDirectory: (storeId) =>
						call("deleteMemoryStoreDirectory", (s) => s.deleteMemoryStoreDirectory(storeId)),
					registerSessionDirectory: (input) =>
						call("registerSessionDirectory", (s) => s.registerSessionDirectory(input)),
					listCustodyHolders: (input) =>
						call("listCustodyHolders", (s) => s.listCustodyHolders(input)),
					lookupSessionDirectory: (sessionId) =>
						call("lookupSessionDirectory", (s) => s.lookupSessionDirectory(sessionId)),
					deleteSessionDirectory: (sessionId) =>
						call("deleteSessionDirectory", (s) => s.deleteSessionDirectory(sessionId)),
					registerAutomationDirectory: (automationId, wsId) =>
						call("registerAutomationDirectory", (s) =>
							s.registerAutomationDirectory(automationId, wsId),
						),
					lookupAutomationWorkspace: (automationId) =>
						call("lookupAutomationWorkspace", (s) => s.lookupAutomationWorkspace(automationId)),
					deleteAutomationDirectory: (automationId) =>
						call("deleteAutomationDirectory", (s) => s.deleteAutomationDirectory(automationId)),
					getFile: (id) =>
						Effect.flatMap(
							call("getFile", (s) => s.getFile(id)),
							untilExpired,
						),
					getFiles: (ids) =>
						Effect.flatMap(
							call("getFiles", (s) => s.getFiles(ids)),
							eachUntilExpired,
						),
					reserveFile: (input) => call("reserveFile", (s) => s.reserveFile(input)),
					expireFileReservation: (id, reservation) =>
						call("expireFileReservation", (s) => s.expireFileReservation(id, reservation)),
					createFile: (input) => call("createFile", (s) => s.createFile(input)),
					pendingSessionCleanup: (workspace) =>
						call("pendingSessionCleanup", (s) => s.pendingSessionCleanup(workspace)),
					confirmSessionCleanup: (workspace, id) =>
						call("confirmSessionCleanup", (s) => s.confirmSessionCleanup(workspace, id)),
					beginRecordErasure: (workspaceId) =>
						call("beginRecordErasure", (s) => s.beginRecordErasure(workspaceId)),
					eraseWorkspaceBytePage: (workspaceId) =>
						call("eraseWorkspaceBytePage", (s) => s.eraseWorkspaceBytePage(workspaceId)),
					confirmBytePurge: (kind, id) =>
						call("confirmBytePurge", (s) => s.confirmBytePurge(kind, id)).pipe(
							Effect.catchDefect((cause) =>
								Effect.logWarning("Byte purge confirmation pending", { kind, id, cause }),
							),
						),
					deleteFile: (id) => call("deleteFile", (s) => s.deleteFile(id)),
					listFiles: (options) => call("listFiles", (s) => s.listFiles(options)),
					getEnvironmentV2: (id) => call("getEnvironmentV2", (s) => s.getEnvironmentV2(id)),
					createEnvironmentV2: (input) =>
						call("createEnvironmentV2", (s) => s.createEnvironmentV2(input)),
					updateEnvironmentV2: (input) =>
						call("updateEnvironmentV2", (s) => s.updateEnvironmentV2(input)),
					setEnvironmentRunnerKey: (input) =>
						call("setEnvironmentRunnerKey", (s) => s.setEnvironmentRunnerKey(input)),
					archiveEnvironmentV2: (input) =>
						call("archiveEnvironmentV2", (s) => s.archiveEnvironmentV2(input)),
					deleteEnvironmentV2: (id) =>
						call("deleteEnvironmentV2", (s) => s.deleteEnvironmentV2(id)),
					listEnvironmentsV2: (options) =>
						call("listEnvironmentsV2", (s) => s.listEnvironmentsV2(options)),
					getAgentV2: (id) => call("getAgentV2", (s) => s.getAgentV2(id)),
					getAgentVersionV2: (agentId, version) =>
						call("getAgentVersionV2", (s) => s.getAgentVersionV2(agentId, version)),
					createAgentV2: (input) => call("createAgentV2", (s) => s.createAgentV2(input)),
					updateAgentV2: (input) => call("updateAgentV2", (s) => s.updateAgentV2(input)),
					setAgentDraftV2: (input) => call("setAgentDraftV2", (s) => s.setAgentDraftV2(input)),
					archiveAgentV2: (input) => call("archiveAgentV2", (s) => s.archiveAgentV2(input)),
					listAgentsV2: (options) => call("listAgentsV2", (s) => s.listAgentsV2(options)),
					listAgentVersionsV2: (options) =>
						call("listAgentVersionsV2", (s) => s.listAgentVersionsV2(options)),
					getArtifactV2: (id) => call("getArtifactV2", (s) => s.getArtifactV2(id)),
					getArtifactVersionV2: (artifactId, version) =>
						call("getArtifactVersionV2", (s) => s.getArtifactVersionV2(artifactId, version)),
					reserveArtifactV2: (input) =>
						call("reserveArtifactV2", (s) => s.reserveArtifactV2(input)),
					expireArtifactReservationV2: (id, reservation) =>
						call("expireArtifactReservationV2", (s) =>
							s.expireArtifactReservationV2(id, reservation),
						),
					createArtifactV2: (input) => call("createArtifactV2", (s) => s.createArtifactV2(input)),
					addArtifactVersionV2: (input) =>
						call("addArtifactVersionV2", (s) => s.addArtifactVersionV2(input)),
					publishArtifactV2: (input) =>
						call("publishArtifactV2", (s) => s.publishArtifactV2(input)),
					unpublishArtifactV2: (id) =>
						call("unpublishArtifactV2", (s) => s.unpublishArtifactV2(id)),
					deleteArtifactV2: (id) => call("deleteArtifactV2", (s) => s.deleteArtifactV2(id)),
					listArtifactsV2: (options) => call("listArtifactsV2", (s) => s.listArtifactsV2(options)),
					listArtifactVersionsV2: (options) =>
						call("listArtifactVersionsV2", (s) => s.listArtifactVersionsV2(options)),
					getMemoryStoreV2: (id) => call("getMemoryStoreV2", (s) => s.getMemoryStoreV2(id)),
					createMemoryStoreV2: (input) =>
						call("createMemoryStoreV2", (s) => s.createMemoryStoreV2(input)),
					updateMemoryStoreV2: (input) =>
						call("updateMemoryStoreV2", (s) => s.updateMemoryStoreV2(input)),
					archiveMemoryStoreV2: (input) =>
						call("archiveMemoryStoreV2", (s) => s.archiveMemoryStoreV2(input)),
					deleteMemoryStorePage: (workspaceId, after, limit) =>
						call("deleteMemoryStorePage", (s) =>
							s.deleteMemoryStorePage(workspaceId, after, limit),
						),
					deleteMemoryStoreV2: (id) =>
						call("deleteMemoryStoreV2", (s) => s.deleteMemoryStoreV2(id)),
					listMemoryStoresV2: (options) =>
						call("listMemoryStoresV2", (s) => s.listMemoryStoresV2(options)),
					getMemoryV2: (storeId, memoryId) =>
						call("getMemoryV2", (s) => s.getMemoryV2(storeId, memoryId)),
					getMemoryByPathV2: (storeId, path) =>
						call("getMemoryByPathV2", (s) => s.getMemoryByPathV2(storeId, path)),
					writeMemoryV2: (input) => call("writeMemoryV2", (s) => s.writeMemoryV2(input)),
					consolidationSources: (input) =>
						call("consolidationSources", (s) => s.consolidationSources(input)),
					commitConsolidation: (input) =>
						call("commitConsolidation", (s) => s.commitConsolidation(input)),
					deleteMemoryV2: (input) => call("deleteMemoryV2", (s) => s.deleteMemoryV2(input)),
					pageMemoryIndex: (options) => call("pageMemoryIndex", (s) => s.pageMemoryIndex(options)),
					claimAutomationResourceRefs: (input) =>
						call("claimAutomationResourceRefs", (s) => s.claimAutomationResourceRefs(input)),
					clearAutomationResourceRefs: (automationId) =>
						call("clearAutomationResourceRefs", (s) => s.clearAutomationResourceRefs(automationId)),
				}
			}

			return makeClientService(stubFor)
		}),
	)

/** Live `TenantClient` layer routing calls to `TenantDO` hosted on `TenantWorker`. */
export const TenantClientLive = makeTenantClientLayer(
	TenantDO.from(Cloudflare.Worker.ref(TenantWorker)),
)

/** Live `TenantClient` layer routing calls to a co-located `TenantDO` namespace binding. */
export const TenantClientLocalLive = makeTenantClientLayer(TenantDO)

/**
 * Wraps an in-process `(tenantId) => TenantStore` provider (e.g. `:memory:` SQLite or a
 * Durable Object's local SQLite in a fixture) as a `TenantClientService`.
 */
export const makeTenantClientFromStores = (
	getStore: (tenantId: string) => TenantStore,
): TenantClientService =>
	makeClientService((tenantId) => {
		const s = () => getStore(tenantId)
		return {
			verifyApiKey: (rawKey) =>
				Effect.promise(async () => s().verifyApiKeyHash(await sha256Hex(rawKey))),
			cutSessionTokens: (sessionId, notBefore) =>
				Effect.sync(() => s().cutSessionTokens(sessionId, notBefore)),
			sessionTokensNotBefore: (sessionId) =>
				Effect.sync(() => s().sessionTokensNotBefore(sessionId)),
			createApiKey: (input) =>
				Effect.promise(async () => {
					const keyHash = await sha256Hex(input.rawKey)
					return s().createApiKey({
						id: input.id,
						prefix: input.prefix,
						keyHash,
						name: input.name,
						...(input.scopesJson === undefined ? {} : { scopesJson: input.scopesJson }),
						...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
					})
				}),
			revokeApiKey: (id) => Effect.sync(() => s().revokeApiKey(id)),
			editingPlatform: (...args) => Effect.sync(() => s().editingPlatform(...args)),
			indexPlatform: (...args) => Effect.sync(() => s().indexPlatform(...args)),
			platformPage: (...args) => Effect.sync(() => s().platformPage(...args)),
			recordListingRows: (rows, mounts) => Effect.sync(() => s().recordListingRows(rows, mounts)),
			pageListingRows: (filter, after, limit) =>
				Effect.sync(() => s().pageListingRows(filter, after, limit)),
			getListingRow: (kind, id, wsId) => Effect.sync(() => s().getListingRow(kind, id, wsId)),
			getListingAgentId: (id, wsId) => Effect.sync(() => s().getListingAgentId(id, wsId)),
			insertAuditChainRow: (row) => Effect.sync(() => s().insertAuditChainRow(row)),
			listAuditChainRows: (wsId, options) =>
				Effect.sync(() => s().listAuditChainRows(wsId, options)),
			listAuditChainRowsChronological: (wsId, options) =>
				Effect.sync(() => s().listAuditChainRowsChronological(wsId, options)),
			recordUsageSettlement: (entry) => Effect.sync(() => s().recordUsageSettlement(entry).alerts),
			recordTimeUsage: (entry) => Effect.sync(() => s().recordTimeUsage(entry).alerts),
			recordRunIndex: (row) =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.sync(() => s().recordRunIndex(row, nowMs)),
				),
			claimRun: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().claimRun(input, nowMs)),
			keyedRun: (keyHash) => Effect.sync(() => s().keyedRun(keyHash)),
			keepRunAnswer: (input) => Effect.sync(() => s().keepRunAnswer(input)),
			releaseRun: (input) => Effect.sync(() => s().releaseRun(input)),
			listFailureIssues: (filter, after, limit) =>
				Effect.sync(() => s().listFailureIssues(filter, after, limit)),
			getFailureIssue: (workspaceId, id) => Effect.sync(() => s().getFailureIssue(workspaceId, id)),
			updateFailureIssue: (workspaceId, id, change) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateFailureIssue(workspaceId, id, change, nowMs),
				),
			createExporter: (...args) => Effect.sync(() => s().createExporter(...args)),
			listExporters: (...args) => Effect.sync(() => s().listExporters(...args)),
			resealExporter: (...args) => Effect.sync(() => s().resealExporter(...args)),
			deleteExporter: (...args) => Effect.sync(() => s().deleteExporter(...args)),
			recordExport: (...args) => Effect.sync(() => s().recordExport(...args)),
			membership: (...args) => Effect.sync(() => s().membership(...args)),
			changeMembership: (...args) => Effect.sync(() => s().changeMembership(...args)),
			activeMember: (...args) => Effect.sync(() => s().activeMember(...args)),
			openDashboard: (...args) => Effect.sync(() => s().openDashboard(...args)),
			getDashboard: (...args) => Effect.sync(() => s().getDashboard(...args)),
			listDashboards: (...args) => Effect.sync(() => s().listDashboards(...args)),
			revokeDashboard: (...args) => Effect.sync(() => s().revokeDashboard(...args)),
			createInvite: (...args) => Effect.sync(() => s().createInvite(...args)),
			listInvites: (...args) => Effect.sync(() => s().listInvites(...args)),
			revokeInvite: (...args) => Effect.sync(() => s().revokeInvite(...args)),
			acceptInvite: (...args) => Effect.sync(() => s().acceptInvite(...args)),
			planExperiment: (...args) => Effect.sync(() => s().planExperiment(...args)),
			getExperiment: (...args) => Effect.sync(() => s().getExperiment(...args)),
			finishExperiment: (...args) => Effect.sync(() => s().finishExperiment(...args)),
			recordExperimentSession: (...args) => Effect.sync(() => s().recordExperimentSession(...args)),
			experimentGoals: (...args) => Effect.sync(() => s().experimentGoals(...args)),
			agentProfiles: (...args) => Effect.sync(() => s().agentProfiles(...args)),
			saveAgentProfile: (...args) => Effect.sync(() => s().saveAgentProfile(...args)),
			oauthGrant: (...args) => Effect.sync(() => s().oauthGrant(...args)),
			createGoal: (...args) => Effect.sync(() => s().createGoal(...args)),
			listGoals: (...args) => Effect.sync(() => s().listGoals(...args)),
			deleteGoal: (...args) => Effect.sync(() => s().deleteGoal(...args)),
			goalRate: (...args) => Effect.sync(() => s().goalRate(...args)),
			writeHistoryStore: (...args) => Effect.sync(() => s().writeHistoryStore(...args)),
			getHistoryStore: (...args) => Effect.sync(() => s().getHistoryStore(...args)),
			listPeople: (...args) => Effect.sync(() => s().listPeople(...args)),
			listRunIndex: (filter, after, limit) =>
				Effect.sync(() => s().listRunIndex(filter, after, limit)),
			groupRunIndex: (filter, groupBy) => Effect.sync(() => s().groupRunIndex(filter, groupBy)),
			listUsageLedgerRows: (filter, options) =>
				Effect.sync(() => s().listUsageLedgerRows(filter, options)),
			aggregateUsageLedgerSeries: (filter, granularity) =>
				Effect.sync(() => s().aggregateUsageLedgerSeries(filter, granularity)),
			eraseWorkspaceRecords: (wsId) => Effect.sync(() => s().eraseWorkspaceRecords(wsId)),
			getWorkspace: (id) => Effect.sync(() => s().getWorkspace(id)),
			ensureDefaultWorkspace: () =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().ensureDefaultWorkspace(nowMs)),
			createWorkspace: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createWorkspace({ ...input, now_ms: nowMs }),
				),
			updateWorkspace: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateWorkspace({ ...input, now_ms: nowMs }),
				),
			archiveWorkspace: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().archiveWorkspace(id, nowMs)),
			restoreWorkspace: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().restoreWorkspace(id, nowMs)),
			beginWorkspaceStop: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().beginWorkspaceStop(id, nowMs)),
			completeWorkspaceStop: (id, requestedAt) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().completeWorkspaceStop(id, requestedAt, nowMs),
				),
			beginWorkspaceErasure: (id, allowDefault) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().beginWorkspaceErasure(id, allowDefault, nowMs),
				),
			completeWorkspaceErasure: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().completeWorkspaceErasure(id, nowMs)),
			listWorkspaces: (options) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().listWorkspaces({ ...options, now_ms: nowMs }),
				),
			createNamedApiKey: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createNamedApiKey({ ...input, now_ms: nowMs }),
				),
			getNamedApiKey: (id) => Effect.sync(() => s().getNamedApiKey(id)),
			getNamedApiKeyByHash: (hash) => Effect.sync(() => s().getNamedApiKeyByHash(hash)),
			recordNamedApiKeyUse: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().recordNamedApiKeyUse(id, nowMs)),
			archiveNamedApiKey: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().archiveNamedApiKey(id, nowMs)),
			listNamedApiKeys: (options) => Effect.sync(() => s().listNamedApiKeys(options)),
			getAuditChainHead: (wsId) => Effect.sync(() => s().getAuditChainHead(wsId)),
			appendAuditChainRecord: (input) => Effect.sync(() => s().appendAuditChainRecord(input)),
			getWorkspaceBudget: (id) => Effect.sync(() => s().getWorkspaceBudget(id)),
			createWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createWorkspaceBudget({ ...input, now_ms: nowMs }),
				),
			updateWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateWorkspaceBudget({ ...input, now_ms: nowMs }),
				),
			pauseWorkspaceBudget: (id, wsId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().pauseWorkspaceBudget(id, wsId, nowMs)),
			resumeWorkspaceBudget: (id, wsId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().resumeWorkspaceBudget(id, wsId, nowMs)),
			archiveWorkspaceBudget: (id, wsId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().archiveWorkspaceBudget(id, wsId, nowMs)),
			listWorkspaceBudgets: (options) => Effect.sync(() => s().listWorkspaceBudgets(options)),
			workspaceBudgetAdmission: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().workspaceBudgetAdmission({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),
			blockingWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().blockingWorkspaceBudget({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),
			isRunawayOverWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().isRunawayOverWorkspaceBudget({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),
			settleWorkspaceBudgets: (input) => Effect.sync(() => s().settleWorkspaceBudgets(input)),
			readTurnContext: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().readTurnContext({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),
			releaseRunningClaim: (input) => Effect.sync(() => s().releaseRunningClaim(input)),
			admissionPlace: (sessionId) => Effect.sync(() => s().admissionPlace(sessionId)),
			leaveAdmissionQueue: (sessionId) => Effect.sync(() => s().leaveAdmissionQueue(sessionId)),
			createEvalSet: (...args) => Effect.sync(() => s().createEvalSet(...args)),
			getEvalSet: (...args) => Effect.sync(() => s().getEvalSet(...args)),
			updateEvalSet: (...args) => Effect.sync(() => s().updateEvalSet(...args)),
			deleteEvalSet: (...args) => Effect.sync(() => s().deleteEvalSet(...args)),
			listEvalSets: (...args) => Effect.sync(() => s().listEvalSets(...args)),
			listEvalRuns: (...args) => Effect.sync(() => s().listEvalRuns(...args)),
			claimedEvalRun: (...args) => Effect.sync(() => s().claimedEvalRun(...args)),
			createEvalRun: (...args) => Effect.sync(() => s().createEvalRun(...args)),
			getEvalRun: (...args) => Effect.sync(() => s().getEvalRun(...args)),
			completeEvalRun: (...args) => Effect.sync(() => s().completeEvalRun(...args)),
			keepEvalCaseGrades: (...args) => Effect.sync(() => s().keepEvalCaseGrades(...args)),
			registerWebhookDirectory: (webhookId, wsId) =>
				Effect.sync(() => s().registerWebhookDirectory(webhookId, wsId)),
			lookupWebhookWorkspace: (webhookId) =>
				Effect.sync(() => s().lookupWebhookWorkspace(webhookId)),
			getWebhookEndpoint: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().getWebhookEndpoint(id, nowMs)),
			createWebhookEndpoint: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
				),
			updateWebhookEndpoint: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
				),
			pauseWebhookEndpoint: (id, wsId, nowMs) =>
				Effect.map(Clock.currentTimeMillis, (clockNow) =>
					s().pauseWebhookEndpoint(id, wsId, nowMs ?? clockNow),
				),
			resumeWebhookEndpoint: (id, wsId, nowMs) =>
				Effect.map(Clock.currentTimeMillis, (clockNow) =>
					s().resumeWebhookEndpoint(id, wsId, nowMs ?? clockNow),
				),
			rotateWebhookSecret: (input) => Effect.sync(() => s().rotateWebhookSecret(input)),
			expirePreviousWebhookSecret: (id, forRev) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().expirePreviousWebhookSecret(id, forRev, nowMs),
				),
			recordWebhookOutcome: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().recordWebhookOutcome({ ...input, now_ms: nowMs }),
				),
			deleteWebhookEndpoint: (id, wsId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteWebhookEndpoint(id, wsId, nowMs)),
			listWebhookEndpoints: (options) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().listWebhookEndpoints({ ...options, now_ms: nowMs }),
				),
			getWebhookSubscriptionAt: (webhookId, occurredAt) =>
				Effect.sync(() => s().getWebhookSubscriptionAt(webhookId, occurredAt)),
			listWebhookSubscriptionHistory: (webhookId) =>
				Effect.sync(() => s().listWebhookSubscriptionHistory(webhookId)),
			registerVaultDirectory: (vaultId, wsId) =>
				Effect.sync(() => s().registerVaultDirectory(vaultId, wsId)),
			lookupVaultWorkspace: (vaultId) => Effect.sync(() => s().lookupVaultWorkspace(vaultId)),
			registerMcpEventSubscriptionDirectory: (subId, wsId) =>
				Effect.sync(() => s().registerMcpEventSubscriptionDirectory(subId, wsId)),
			lookupMcpEventSubscriptionWorkspace: (subId) =>
				Effect.sync(() => s().lookupMcpEventSubscriptionWorkspace(subId)),
			deleteMcpEventSubscriptionDirectory: (subId) =>
				Effect.sync(() => s().deleteMcpEventSubscriptionDirectory(subId)),
			getVault: (id) => Effect.sync(() => s().getVault(id)),
			createVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createVault({ ...input, now_ms: nowMs }),
				),
			updateVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateVault({ ...input, now_ms: nowMs }),
				),
			archiveVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().archiveVault({ ...input, now_ms: nowMs }),
				),
			deleteVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().deleteVault({ ...input, now_ms: nowMs }),
				),
			confirmVaultSealed: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().confirmVaultSealed(id, nowMs)),
			listVaults: (options) => Effect.sync(() => s().listVaults(options)),
			listPendingVaultSeals: () => Effect.sync(() => s().listPendingVaultSeals()),
			getCredential: (id) => Effect.sync(() => s().getCredential(id)),
			getActiveCredentialByUrlClaim: (urlClaim) =>
				Effect.sync(() => s().getActiveCredentialByUrlClaim(urlClaim)),
			listActiveCredentialsInVault: (vaultId) =>
				Effect.sync(() => s().listActiveCredentialsInVault(vaultId)),
			createCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createCredential({ ...input, now_ms: nowMs }),
				),
			confirmCredentialStored: (input) => Effect.sync(() => s().confirmCredentialStored(input)),
			rotateCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().rotateCredential({ ...input, now_ms: nowMs }),
				),
			updateCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateCredential({ ...input, now_ms: nowMs }),
				),
			archiveCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().archiveCredential({ ...input, now_ms: nowMs }),
				),
			deleteCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().deleteCredential({ ...input, now_ms: nowMs }),
				),
			confirmCredentialErased: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().confirmCredentialErased({ ...input, now_ms: nowMs }),
				),
			listCredentials: (options) => Effect.sync(() => s().listCredentials(options)),
			listPendingCredentialErasures: () => Effect.sync(() => s().listPendingCredentialErasures()),
			getMcpEventSubscription: (id) => Effect.sync(() => s().getMcpEventSubscription(id)),
			configureMcpEventSubscription: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().configureMcpEventSubscription({ ...input, now_ms: nowMs }),
				),
			listMcpEventSubscriptions: (options) =>
				Effect.sync(() => s().listMcpEventSubscriptions(options)),
			claimMcpEventLease: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().claimMcpEventLease({ ...input, now_ms: nowMs }),
				),
			settleMcpEventLease: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().settleMcpEventLease({ ...input, now_ms: nowMs }),
				),
			expireMcpEventLease: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().expireMcpEventLease({ ...input, now_ms: nowMs }),
				),
			revokeMcpEventSubscription: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().revokeMcpEventSubscription({ id, now_ms: nowMs }),
				),
			claimMcpEventCleanup: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().claimMcpEventCleanup({ ...input, now_ms: nowMs }),
				),
			settleMcpEventCleanup: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().settleMcpEventCleanup({ ...input, now_ms: nowMs }),
				),
			expireMcpEventCleanup: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().expireMcpEventCleanup({ ...input, now_ms: nowMs }),
				),
			authorizeMcpEventDelivery: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().authorizeMcpEventDelivery({ ...input, now_ms: nowMs }),
				),
			eraseMcpEventSubscription: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().eraseMcpEventSubscription(id, nowMs)),
			registerFileDirectory: (fileId, wsId) =>
				Effect.sync(() => s().registerFileDirectory(fileId, wsId)),
			lookupFileWorkspace: (fileId) => Effect.sync(() => s().lookupFileWorkspace(fileId)),
			deleteFileDirectory: (fileId) => Effect.sync(() => s().deleteFileDirectory(fileId)),
			registerEnvironmentDirectory: (envId, wsId) =>
				Effect.sync(() => s().registerEnvironmentDirectory(envId, wsId)),
			lookupEnvironmentWorkspace: (envId) =>
				Effect.sync(() => s().lookupEnvironmentWorkspace(envId)),
			deleteEnvironmentDirectory: (envId) =>
				Effect.sync(() => s().deleteEnvironmentDirectory(envId)),
			registerAgentDirectory: (agentId, wsId) =>
				Effect.sync(() => s().registerAgentDirectory(agentId, wsId)),
			lookupAgentWorkspace: (agentId) => Effect.sync(() => s().lookupAgentWorkspace(agentId)),
			deleteAgentDirectory: (agentId) => Effect.sync(() => s().deleteAgentDirectory(agentId)),
			registerArtifactDirectory: (artifactId, wsId) =>
				Effect.sync(() => s().registerArtifactDirectory(artifactId, wsId)),
			lookupArtifactWorkspace: (artifactId) =>
				Effect.sync(() => s().lookupArtifactWorkspace(artifactId)),
			deleteArtifactDirectory: (artifactId) =>
				Effect.sync(() => s().deleteArtifactDirectory(artifactId)),
			registerMemoryStoreDirectory: (storeId, wsId) =>
				Effect.sync(() => s().registerMemoryStoreDirectory(storeId, wsId)),
			lookupMemoryStoreWorkspace: (storeId) =>
				Effect.sync(() => s().lookupMemoryStoreWorkspace(storeId)),
			deleteMemoryStoreDirectory: (storeId) =>
				Effect.sync(() => s().deleteMemoryStoreDirectory(storeId)),
			registerSessionDirectory: (input) => Effect.sync(() => s().registerSessionDirectory(input)),
			listCustodyHolders: (input) => Effect.sync(() => s().listCustodyHolders(input)),
			lookupSessionDirectory: (sessionId) =>
				Effect.sync(() => s().lookupSessionDirectory(sessionId)),
			deleteSessionDirectory: (sessionId) =>
				Effect.sync(() => s().deleteSessionDirectory(sessionId)),
			registerAutomationDirectory: (automationId, wsId) =>
				Effect.sync(() => s().registerAutomationDirectory(automationId, wsId)),
			lookupAutomationWorkspace: (automationId) =>
				Effect.sync(() => s().lookupAutomationWorkspace(automationId)),
			deleteAutomationDirectory: (automationId) =>
				Effect.sync(() => s().deleteAutomationDirectory(automationId)),
			getFile: (id) => Effect.suspend(() => untilExpired(s().getFile(id))),
			getFiles: (ids) => Effect.suspend(() => eachUntilExpired(s().getFiles(ids))),
			reserveFile: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().reserveFile({ ...input, now_ms: nowMs }),
				),
			expireFileReservation: (id, reservation) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().expireFileReservation(id, reservation, nowMs),
				),
			createFile: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().createFile({ ...input, now_ms: nowMs })),
			pendingSessionCleanup: (workspace) => Effect.sync(() => s().pendingSessionCleanup(workspace)),
			confirmSessionCleanup: (workspace, id) =>
				Effect.sync(() => s().confirmSessionCleanup(workspace, id)),
			beginRecordErasure: (workspaceId) => Effect.sync(() => s().beginRecordErasure(workspaceId)),
			eraseWorkspaceBytePage: (workspaceId) =>
				Effect.map(Clock.currentTimeMillis, (now) => s().eraseWorkspaceBytePage(workspaceId, now)),
			confirmBytePurge: (kind, id) => Effect.sync(() => s().confirmBytePurge(kind, id)),
			deleteFile: (id) => Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteFile(id, nowMs)),
			listFiles: (options) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().listFiles({ ...options, now_ms: nowMs }),
				),
			getEnvironmentV2: (id) => Effect.sync(() => s().getEnvironmentV2(id)),
			createEnvironmentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createEnvironmentV2({ ...input, now_ms: nowMs }),
				),
			updateEnvironmentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateEnvironmentV2({ ...input, now_ms: nowMs }),
				),
			setEnvironmentRunnerKey: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().setEnvironmentRunnerKey({ ...input, now_ms: nowMs }),
				),
			archiveEnvironmentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().archiveEnvironmentV2({ ...input, now_ms: nowMs }),
				),
			deleteEnvironmentV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteEnvironmentV2(id, nowMs)),
			listEnvironmentsV2: (options) => Effect.sync(() => s().listEnvironmentsV2(options)),
			getAgentV2: (id) => Effect.sync(() => s().getAgentV2(id)),
			getAgentVersionV2: (agentId, version) =>
				Effect.sync(() => s().getAgentVersionV2(agentId, version)),
			createAgentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createAgentV2({ ...input, now_ms: nowMs }),
				),
			updateAgentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateAgentV2({ ...input, now_ms: nowMs }),
				),
			setAgentDraftV2: (input) => Effect.sync(() => s().setAgentDraftV2(input)),
			archiveAgentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().archiveAgentV2({ ...input, now_ms: nowMs }),
				),
			listAgentsV2: (options) => Effect.sync(() => s().listAgentsV2(options)),
			listAgentVersionsV2: (options) => Effect.sync(() => s().listAgentVersionsV2(options)),
			getArtifactV2: (id) => Effect.sync(() => s().getArtifactV2(id)),
			getArtifactVersionV2: (artifactId, version) =>
				Effect.sync(() => s().getArtifactVersionV2(artifactId, version)),
			reserveArtifactV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().reserveArtifactV2({ ...input, now_ms: nowMs }),
				),
			expireArtifactReservationV2: (id, reservation) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().expireArtifactReservationV2(id, reservation, nowMs),
				),
			createArtifactV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createArtifactV2({ ...input, now_ms: nowMs }),
				),
			addArtifactVersionV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().addArtifactVersionV2({ ...input, now_ms: nowMs }),
				),
			publishArtifactV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().publishArtifactV2({ ...input, now_ms: nowMs }),
				),
			unpublishArtifactV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().unpublishArtifactV2(id, nowMs)),
			deleteArtifactV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteArtifactV2(id, nowMs)),
			listArtifactsV2: (options) => Effect.sync(() => s().listArtifactsV2(options)),
			listArtifactVersionsV2: (options) => Effect.sync(() => s().listArtifactVersionsV2(options)),
			getMemoryStoreV2: (id) => Effect.sync(() => s().getMemoryStoreV2(id)),
			createMemoryStoreV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createMemoryStoreV2({ ...input, now_ms: nowMs }),
				),
			updateMemoryStoreV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateMemoryStoreV2({ ...input, now_ms: nowMs }),
				),
			archiveMemoryStoreV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().archiveMemoryStoreV2({ ...input, now_ms: nowMs }),
				),
			deleteMemoryStorePage: (workspaceId, after, limit) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().deleteMemoryStorePage(workspaceId, after, limit, nowMs),
				),
			deleteMemoryStoreV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteMemoryStoreV2(id, nowMs)),
			listMemoryStoresV2: (options) => Effect.sync(() => s().listMemoryStoresV2(options)),
			getMemoryV2: (storeId, memoryId) => Effect.sync(() => s().getMemoryV2(storeId, memoryId)),
			getMemoryByPathV2: (storeId, path) => Effect.sync(() => s().getMemoryByPathV2(storeId, path)),
			writeMemoryV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().writeMemoryV2({ ...input, now_ms: nowMs }),
				),
			consolidationSources: (input) => Effect.sync(() => s().consolidationSources(input)),
			commitConsolidation: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().commitConsolidation({
						...input,
						write: input.write === null ? null : { ...input.write, now_ms: nowMs },
					}),
				),
			deleteMemoryV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().deleteMemoryV2({ ...input, now_ms: nowMs }),
				),
			pageMemoryIndex: (options) => Effect.sync(() => s().pageMemoryIndex(options)),
			claimAutomationResourceRefs: (input) =>
				Effect.sync(() => s().claimAutomationResourceRefs(input)),
			clearAutomationResourceRefs: (automationId) =>
				Effect.sync(() => s().clearAutomationResourceRefs(automationId)),
		}
	})
