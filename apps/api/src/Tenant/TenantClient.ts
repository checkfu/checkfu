import * as Cloudflare from "@alchemy.run/cloudflare"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { placedStub, placement } from "../Placement.ts"
import { TenantDO } from "./Tenant.do.ts"
import type { TenantObjectShape } from "./Tenant.do.ts"
import { sha256Hex } from "./TenantStore.ts"
import type {
	TenantAgentRecord,
	TenantArtifactRecord,
	TenantChannelRecord,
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
import { TenantWorker } from "./TenantWorkerDef.ts"

export type TenantStub = TenantObjectShape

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
	readonly resolveChannelWorkspace: (channelId: string) => Effect.Effect<string | null>
	readonly getChannelById: (channelId: string) => Effect.Effect<TenantChannelRecord | null>
}

export class TenantClient extends Context.Service<TenantClient, TenantClientService>()(
	"@checkfu/api/TenantClient",
) {}

const makeClientService = (forTenant: (tenantId: string) => TenantStub): TenantClientService => {
	const directory = forTenant(DEFAULT_WORKSPACE_ID)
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
	const resolveChannelWorkspace = (channelId: string): Effect.Effect<string | null> =>
		directory.lookupChannelWorkspace(channelId)
	return {
		forTenant,
		directory,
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
		resolveChannelWorkspace,
		getChannelById: (channelId) =>
			Effect.flatMap(resolveChannelWorkspace(channelId), (workspaceId) =>
				workspaceId === null
					? Effect.succeed(null)
					: forTenant(workspaceId).getChannel(channelId, workspaceId),
			),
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
			const stubs = placedStub(namespace, where)
			const run = <A, E2>(effect: Effect.Effect<A, E2, RuntimeContext>): Effect.Effect<A> =>
				effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)

			const stubFor = (tenantId: string): TenantStub => {
				const call = <A, E>(
					fn: (stub: ReturnType<typeof stubs>) => Effect.Effect<A, E, RuntimeContext>,
				): Effect.Effect<A> => Effect.suspend(() => run(fn(stubs(tenantId))))
				return {
					ensureTenant: (id, name) => call((s) => s.ensureTenant(id, name)),
					ensureDefaultEnvironment: (id) => call((s) => s.ensureDefaultEnvironment(id)),
					verifyApiKey: (rawKey) => call((s) => s.verifyApiKey(rawKey)),
					createApiKey: (input) => call((s) => s.createApiKey(input)),
					revokeApiKey: (id) => call((s) => s.revokeApiKey(id)),
					putAgent: (input) => call((s) => s.putAgent(input)),
					getAgent: (id) => call((s) => s.getAgent(id)),
					listAgents: (options) => call((s) => s.listAgents(options)),
					putEnvironment: (input) => call((s) => s.putEnvironment(input)),
					getEnvironment: (id) => call((s) => s.getEnvironment(id)),
					createSessionIndex: (input) => call((s) => s.createSessionIndex(input)),
					getSessionIndex: (id) => call((s) => s.getSessionIndex(id)),
					findActiveSessionByReuseKey: (reuseKey) =>
						call((s) => s.findActiveSessionByReuseKey(reuseKey)),
					syncSessionStatus: (input) => call((s) => s.syncSessionStatus(input)),
					listSessionsIndex: (options) => call((s) => s.listSessionsIndex(options)),
					putBudget: (input) => call((s) => s.putBudget(input)),
					isBlockedByBudget: (input) => call((s) => s.isBlockedByBudget(input)),
					settleUsageBatch: (items) => call((s) => s.settleUsageBatch(items)),
					appendAuditEvent: (input) => call((s) => s.appendAuditEvent(input)),
					listAuditEvents: (options) => call((s) => s.listAuditEvents(options)),
					recordListingRows: (rows, mounts) => call((s) => s.recordListingRows(rows, mounts)),
					pageListingRows: (filter, after, limit) =>
						call((s) => s.pageListingRows(filter, after, limit)),
					getListingRow: (kind, id, wsId) => call((s) => s.getListingRow(kind, id, wsId)),
					insertAuditChainRow: (row) => call((s) => s.insertAuditChainRow(row)),
					listAuditChainRows: (wsId, options) => call((s) => s.listAuditChainRows(wsId, options)),
					listAuditChainRowsChronological: (wsId, action) =>
						call((s) => s.listAuditChainRowsChronological(wsId, action)),
					deleteAuditChainRowsByWorkspace: (wsId) =>
						call((s) => s.deleteAuditChainRowsByWorkspace(wsId)),
					recordUsageLedgerRow: (entry) => call((s) => s.recordUsageLedgerRow(entry)),
					listUsageLedgerRows: (filter, options) =>
						call((s) => s.listUsageLedgerRows(filter, options)),
					listUsageLedgerRowsChronological: (filter) =>
						call((s) => s.listUsageLedgerRowsChronological(filter)),
					deleteUsageLedgerRowsBySession: (wsId, sessionId) =>
						call((s) => s.deleteUsageLedgerRowsBySession(wsId, sessionId)),
					deleteUsageLedgerRowsByWorkspace: (wsId) =>
						call((s) => s.deleteUsageLedgerRowsByWorkspace(wsId)),
					getWorkspace: (id) => call((s) => s.getWorkspace(id)),
					ensureDefaultWorkspace: () => call((s) => s.ensureDefaultWorkspace()),
					createWorkspace: (input) => call((s) => s.createWorkspace(input)),
					updateWorkspace: (input) => call((s) => s.updateWorkspace(input)),
					archiveWorkspace: (id) => call((s) => s.archiveWorkspace(id)),
					restoreWorkspace: (id) => call((s) => s.restoreWorkspace(id)),
					beginWorkspaceErasure: (id, allowDefault) =>
						call((s) => s.beginWorkspaceErasure(id, allowDefault)),
					completeWorkspaceErasure: (id) => call((s) => s.completeWorkspaceErasure(id)),
					listWorkspaces: (options) => call((s) => s.listWorkspaces(options)),
					createNamedApiKey: (input) => call((s) => s.createNamedApiKey(input)),
					getNamedApiKey: (id) => call((s) => s.getNamedApiKey(id)),
					getNamedApiKeyByHash: (hash) => call((s) => s.getNamedApiKeyByHash(hash)),
					archiveNamedApiKey: (id) => call((s) => s.archiveNamedApiKey(id)),
					listNamedApiKeys: (options) => call((s) => s.listNamedApiKeys(options)),
					getAuditChainHead: (wsId) => call((s) => s.getAuditChainHead(wsId)),
					appendAuditChainRecord: (input) => call((s) => s.appendAuditChainRecord(input)),
					getWorkspaceBudget: (id) => call((s) => s.getWorkspaceBudget(id)),
					createWorkspaceBudget: (input) => call((s) => s.createWorkspaceBudget(input)),
					updateWorkspaceBudget: (input) => call((s) => s.updateWorkspaceBudget(input)),
					pauseWorkspaceBudget: (id, wsId) => call((s) => s.pauseWorkspaceBudget(id, wsId)),
					resumeWorkspaceBudget: (id, wsId) => call((s) => s.resumeWorkspaceBudget(id, wsId)),
					archiveWorkspaceBudget: (id, wsId) => call((s) => s.archiveWorkspaceBudget(id, wsId)),
					listWorkspaceBudgets: (options) => call((s) => s.listWorkspaceBudgets(options)),
					getMatchingActiveBudgetIds: (input) => call((s) => s.getMatchingActiveBudgetIds(input)),
					recordWorkspaceBudgetSpend: (input) => call((s) => s.recordWorkspaceBudgetSpend(input)),
					isBlockedByWorkspaceBudget: (input) => call((s) => s.isBlockedByWorkspaceBudget(input)),
					isRunawayOverWorkspaceBudget: (input) =>
						call((s) => s.isRunawayOverWorkspaceBudget(input)),
					getErasureJob: (id) => call((s) => s.getErasureJob(id)),
					openErasureJob: (input) => call((s) => s.openErasureJob(input)),
					advanceErasureJobStage: (input) => call((s) => s.advanceErasureJobStage(input)),
					markErasureJobBlocked: (input) => call((s) => s.markErasureJobBlocked(input)),
					retryErasureJob: (id, wsId) => call((s) => s.retryErasureJob(id, wsId)),
					completeErasureJob: (input) => call((s) => s.completeErasureJob(input)),
					listErasureJobs: (options) => call((s) => s.listErasureJobs(options)),
					registerWebhookDirectory: (webhookId, wsId) =>
						call((s) => s.registerWebhookDirectory(webhookId, wsId)),
					lookupWebhookWorkspace: (webhookId) => call((s) => s.lookupWebhookWorkspace(webhookId)),
					getWebhookEndpoint: (id) => call((s) => s.getWebhookEndpoint(id)),
					createWebhookEndpoint: (input) => call((s) => s.createWebhookEndpoint(input)),
					updateWebhookEndpoint: (input) => call((s) => s.updateWebhookEndpoint(input)),
					pauseWebhookEndpoint: (id, wsId, nowMs) =>
						call((s) => s.pauseWebhookEndpoint(id, wsId, nowMs)),
					resumeWebhookEndpoint: (id, wsId, nowMs) =>
						call((s) => s.resumeWebhookEndpoint(id, wsId, nowMs)),
					rotateWebhookSecret: (input) => call((s) => s.rotateWebhookSecret(input)),
					expirePreviousWebhookSecret: (id, forRev) =>
						call((s) => s.expirePreviousWebhookSecret(id, forRev)),
					recordWebhookOutcome: (input) => call((s) => s.recordWebhookOutcome(input)),
					deleteWebhookEndpoint: (id, wsId) => call((s) => s.deleteWebhookEndpoint(id, wsId)),
					listWebhookEndpoints: (options) => call((s) => s.listWebhookEndpoints(options)),
					getWebhookSubscriptionAt: (webhookId, occurredAt) =>
						call((s) => s.getWebhookSubscriptionAt(webhookId, occurredAt)),
					listWebhookSubscriptionHistory: (webhookId) =>
						call((s) => s.listWebhookSubscriptionHistory(webhookId)),
					registerVaultDirectory: (vaultId, wsId) =>
						call((s) => s.registerVaultDirectory(vaultId, wsId)),
					lookupVaultWorkspace: (vaultId) => call((s) => s.lookupVaultWorkspace(vaultId)),
					registerMcpEventSubscriptionDirectory: (subId, wsId) =>
						call((s) => s.registerMcpEventSubscriptionDirectory(subId, wsId)),
					lookupMcpEventSubscriptionWorkspace: (subId) =>
						call((s) => s.lookupMcpEventSubscriptionWorkspace(subId)),
					deleteMcpEventSubscriptionDirectory: (subId) =>
						call((s) => s.deleteMcpEventSubscriptionDirectory(subId)),
					getVault: (id) => call((s) => s.getVault(id)),
					createVault: (input) => call((s) => s.createVault(input)),
					updateVault: (input) => call((s) => s.updateVault(input)),
					archiveVault: (input) => call((s) => s.archiveVault(input)),
					deleteVault: (input) => call((s) => s.deleteVault(input)),
					confirmVaultSealed: (id) => call((s) => s.confirmVaultSealed(id)),
					listVaults: (options) => call((s) => s.listVaults(options)),
					listPendingVaultSeals: () => call((s) => s.listPendingVaultSeals()),
					getCredential: (id) => call((s) => s.getCredential(id)),
					getActiveCredentialByUrlClaim: (urlClaim) =>
						call((s) => s.getActiveCredentialByUrlClaim(urlClaim)),
					listActiveCredentialsInVault: (vaultId) =>
						call((s) => s.listActiveCredentialsInVault(vaultId)),
					createCredential: (input) => call((s) => s.createCredential(input)),
					confirmCredentialStored: (input) => call((s) => s.confirmCredentialStored(input)),
					rotateCredential: (input) => call((s) => s.rotateCredential(input)),
					updateCredential: (input) => call((s) => s.updateCredential(input)),
					archiveCredential: (input) => call((s) => s.archiveCredential(input)),
					deleteCredential: (input) => call((s) => s.deleteCredential(input)),
					confirmCredentialErased: (input) => call((s) => s.confirmCredentialErased(input)),
					listCredentials: (options) => call((s) => s.listCredentials(options)),
					listPendingCredentialErasures: () => call((s) => s.listPendingCredentialErasures()),
					getMcpEventSubscription: (id) => call((s) => s.getMcpEventSubscription(id)),
					configureMcpEventSubscription: (input) =>
						call((s) => s.configureMcpEventSubscription(input)),
					listMcpEventSubscriptions: (options) => call((s) => s.listMcpEventSubscriptions(options)),
					claimMcpEventLease: (input) => call((s) => s.claimMcpEventLease(input)),
					settleMcpEventLease: (input) => call((s) => s.settleMcpEventLease(input)),
					expireMcpEventLease: (input) => call((s) => s.expireMcpEventLease(input)),
					revokeMcpEventSubscription: (id) => call((s) => s.revokeMcpEventSubscription(id)),
					claimMcpEventCleanup: (input) => call((s) => s.claimMcpEventCleanup(input)),
					settleMcpEventCleanup: (input) => call((s) => s.settleMcpEventCleanup(input)),
					expireMcpEventCleanup: (input) => call((s) => s.expireMcpEventCleanup(input)),
					authorizeMcpEventDelivery: (input) => call((s) => s.authorizeMcpEventDelivery(input)),
					eraseMcpEventSubscription: (id) => call((s) => s.eraseMcpEventSubscription(id)),
					registerFileDirectory: (fileId, wsId) =>
						call((s) => s.registerFileDirectory(fileId, wsId)),
					lookupFileWorkspace: (fileId) => call((s) => s.lookupFileWorkspace(fileId)),
					deleteFileDirectory: (fileId) => call((s) => s.deleteFileDirectory(fileId)),
					registerEnvironmentDirectory: (envId, wsId) =>
						call((s) => s.registerEnvironmentDirectory(envId, wsId)),
					lookupEnvironmentWorkspace: (envId) => call((s) => s.lookupEnvironmentWorkspace(envId)),
					deleteEnvironmentDirectory: (envId) => call((s) => s.deleteEnvironmentDirectory(envId)),
					registerAgentDirectory: (agentId, wsId) =>
						call((s) => s.registerAgentDirectory(agentId, wsId)),
					lookupAgentWorkspace: (agentId) => call((s) => s.lookupAgentWorkspace(agentId)),
					deleteAgentDirectory: (agentId) => call((s) => s.deleteAgentDirectory(agentId)),
					registerArtifactDirectory: (artifactId, wsId) =>
						call((s) => s.registerArtifactDirectory(artifactId, wsId)),
					lookupArtifactWorkspace: (artifactId) =>
						call((s) => s.lookupArtifactWorkspace(artifactId)),
					deleteArtifactDirectory: (artifactId) =>
						call((s) => s.deleteArtifactDirectory(artifactId)),
					registerMemoryStoreDirectory: (storeId, wsId) =>
						call((s) => s.registerMemoryStoreDirectory(storeId, wsId)),
					lookupMemoryStoreWorkspace: (storeId) =>
						call((s) => s.lookupMemoryStoreWorkspace(storeId)),
					deleteMemoryStoreDirectory: (storeId) =>
						call((s) => s.deleteMemoryStoreDirectory(storeId)),
					registerSessionDirectory: (input) => call((s) => s.registerSessionDirectory(input)),
					lookupSessionDirectory: (sessionId) => call((s) => s.lookupSessionDirectory(sessionId)),
					deleteSessionDirectory: (sessionId) => call((s) => s.deleteSessionDirectory(sessionId)),
					getFile: (id) => call((s) => s.getFile(id)),
					reserveFile: (input) => call((s) => s.reserveFile(input)),
					expireFileReservation: (id, reservation) =>
						call((s) => s.expireFileReservation(id, reservation)),
					createFile: (input) => call((s) => s.createFile(input)),
					deleteFile: (id) => call((s) => s.deleteFile(id)),
					listFiles: (options) => call((s) => s.listFiles(options)),
					listExpiredFiles: (limit) => call((s) => s.listExpiredFiles(limit)),
					getEnvironmentV2: (id) => call((s) => s.getEnvironmentV2(id)),
					createEnvironmentV2: (input) => call((s) => s.createEnvironmentV2(input)),
					updateEnvironmentV2: (input) => call((s) => s.updateEnvironmentV2(input)),
					setEnvironmentRunnerKey: (input) => call((s) => s.setEnvironmentRunnerKey(input)),
					archiveEnvironmentV2: (input) => call((s) => s.archiveEnvironmentV2(input)),
					deleteEnvironmentV2: (id) => call((s) => s.deleteEnvironmentV2(id)),
					listEnvironmentsV2: (options) => call((s) => s.listEnvironmentsV2(options)),
					getAgentV2: (id) => call((s) => s.getAgentV2(id)),
					getAgentVersionV2: (agentId, version) =>
						call((s) => s.getAgentVersionV2(agentId, version)),
					createAgentV2: (input) => call((s) => s.createAgentV2(input)),
					updateAgentV2: (input) => call((s) => s.updateAgentV2(input)),
					archiveAgentV2: (input) => call((s) => s.archiveAgentV2(input)),
					listAgentsV2: (options) => call((s) => s.listAgentsV2(options)),
					listAgentVersionsV2: (options) => call((s) => s.listAgentVersionsV2(options)),
					getArtifactV2: (id) => call((s) => s.getArtifactV2(id)),
					getArtifactVersionV2: (artifactId, version) =>
						call((s) => s.getArtifactVersionV2(artifactId, version)),
					reserveArtifactV2: (input) => call((s) => s.reserveArtifactV2(input)),
					expireArtifactReservationV2: (id, reservation) =>
						call((s) => s.expireArtifactReservationV2(id, reservation)),
					createArtifactV2: (input) => call((s) => s.createArtifactV2(input)),
					addArtifactVersionV2: (input) => call((s) => s.addArtifactVersionV2(input)),
					publishArtifactV2: (input) => call((s) => s.publishArtifactV2(input)),
					unpublishArtifactV2: (id) => call((s) => s.unpublishArtifactV2(id)),
					deleteArtifactV2: (id) => call((s) => s.deleteArtifactV2(id)),
					listArtifactsV2: (options) => call((s) => s.listArtifactsV2(options)),
					listArtifactVersionsV2: (options) => call((s) => s.listArtifactVersionsV2(options)),
					getMemoryStoreV2: (id) => call((s) => s.getMemoryStoreV2(id)),
					createMemoryStoreV2: (input) => call((s) => s.createMemoryStoreV2(input)),
					updateMemoryStoreV2: (input) => call((s) => s.updateMemoryStoreV2(input)),
					archiveMemoryStoreV2: (input) => call((s) => s.archiveMemoryStoreV2(input)),
					deleteMemoryStoreV2: (id) => call((s) => s.deleteMemoryStoreV2(id)),
					listMemoryStoresV2: (options) => call((s) => s.listMemoryStoresV2(options)),
					getMemoryV2: (storeId, memoryId) => call((s) => s.getMemoryV2(storeId, memoryId)),
					getMemoryByPathV2: (storeId, path) => call((s) => s.getMemoryByPathV2(storeId, path)),
					writeMemoryV2: (input) => call((s) => s.writeMemoryV2(input)),
					deleteMemoryV2: (input) => call((s) => s.deleteMemoryV2(input)),
					listMemoriesV2: (options) => call((s) => s.listMemoriesV2(options)),
					registerChannelDirectory: (channelId, wsId) =>
						call((s) => s.registerChannelDirectory(channelId, wsId)),
					lookupChannelWorkspace: (channelId) => call((s) => s.lookupChannelWorkspace(channelId)),
					deleteChannelDirectory: (channelId) => call((s) => s.deleteChannelDirectory(channelId)),
					createChannel: (input) => call((s) => s.createChannel(input)),
					getChannel: (id, wsId) => call((s) => s.getChannel(id, wsId)),
					listChannels: (options) => call((s) => s.listChannels(options)),
					updateChannel: (input) => call((s) => s.updateChannel(input)),
					deleteChannel: (id, wsId) => call((s) => s.deleteChannel(id, wsId)),
					claimChannelDelivery: (input) => call((s) => s.claimChannelDelivery(input)),
					getChannelSession: (wsId, key) => call((s) => s.getChannelSession(wsId, key)),
					bindChannelSession: (input) => call((s) => s.bindChannelSession(input)),
					upsertWorkspaceInteraction: (input) => call((s) => s.upsertWorkspaceInteraction(input)),
					listWorkspaceInteractions: (options) => call((s) => s.listWorkspaceInteractions(options)),
					listSessionIdsWithPendingInteractions: (wsId) =>
						call((s) => s.listSessionIdsWithPendingInteractions(wsId)),
				}
			}

			return makeClientService(stubFor)
		}),
	)

export const TenantClientLive = makeTenantClientLayer(
	TenantDO.from(Cloudflare.Worker.ref(TenantWorker)),
)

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
			ensureTenant: (id, name) => Effect.sync(() => s().ensureTenant(id, name)),
			ensureDefaultEnvironment: (id) => Effect.sync(() => s().ensureDefaultEnvironment(id)),
			verifyApiKey: (rawKey) =>
				Effect.promise(async () => s().verifyApiKeyHash(await sha256Hex(rawKey))),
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
			putAgent: (input) => Effect.sync(() => s().putAgent(input)),
			getAgent: (id) => Effect.sync(() => s().getAgent(id)),
			listAgents: (options) => Effect.sync(() => s().listAgents(options)),
			putEnvironment: (input) => Effect.sync(() => s().putEnvironment(input)),
			getEnvironment: (id) => Effect.sync(() => s().getEnvironment(id)),
			createSessionIndex: (input) => Effect.sync(() => s().createSessionIndex(input)),
			getSessionIndex: (id) => Effect.sync(() => s().getSessionIndex(id)),
			findActiveSessionByReuseKey: (reuseKey) =>
				Effect.sync(() => s().findActiveSessionByReuseKey(reuseKey)),
			syncSessionStatus: (input) => Effect.sync(() => s().syncSessionStatus(input)),
			listSessionsIndex: (options) => Effect.sync(() => s().listSessionsIndex(options)),
			putBudget: (input) => Effect.sync(() => s().putBudget(input)),
			isBlockedByBudget: (input) => Effect.sync(() => s().isBlockedByBudget(input)),
			settleUsageBatch: (items) => Effect.sync(() => s().settleUsageBatch(items)),
			appendAuditEvent: (input) => Effect.sync(() => s().appendAuditEvent(input)),
			listAuditEvents: (options) => Effect.sync(() => s().listAuditEvents(options)),
			recordListingRows: (rows, mounts) => Effect.sync(() => s().recordListingRows(rows, mounts)),
			pageListingRows: (filter, after, limit) =>
				Effect.sync(() => s().pageListingRows(filter, after, limit)),
			getListingRow: (kind, id, wsId) => Effect.sync(() => s().getListingRow(kind, id, wsId)),
			insertAuditChainRow: (row) => Effect.sync(() => s().insertAuditChainRow(row)),
			listAuditChainRows: (wsId, options) =>
				Effect.sync(() => s().listAuditChainRows(wsId, options)),
			listAuditChainRowsChronological: (wsId, action) =>
				Effect.sync(() => s().listAuditChainRowsChronological(wsId, action)),
			deleteAuditChainRowsByWorkspace: (wsId) =>
				Effect.sync(() => s().deleteAuditChainRowsByWorkspace(wsId)),
			recordUsageLedgerRow: (entry) => Effect.sync(() => s().recordUsageLedgerRow(entry)),
			listUsageLedgerRows: (filter, options) =>
				Effect.sync(() => s().listUsageLedgerRows(filter, options)),
			listUsageLedgerRowsChronological: (filter) =>
				Effect.sync(() => s().listUsageLedgerRowsChronological(filter)),
			deleteUsageLedgerRowsBySession: (wsId, sessionId) =>
				Effect.sync(() => s().deleteUsageLedgerRowsBySession(wsId, sessionId)),
			deleteUsageLedgerRowsByWorkspace: (wsId) =>
				Effect.sync(() => s().deleteUsageLedgerRowsByWorkspace(wsId)),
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
			getMatchingActiveBudgetIds: (input) =>
				Effect.sync(() => s().getMatchingActiveBudgetIds(input)),
			recordWorkspaceBudgetSpend: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().recordWorkspaceBudgetSpend({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),
			isBlockedByWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().isBlockedByWorkspaceBudget({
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
			getErasureJob: (id) => Effect.sync(() => s().getErasureJob(id)),
			openErasureJob: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().openErasureJob({ ...input, now_ms: nowMs }),
				),
			advanceErasureJobStage: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().advanceErasureJobStage({ ...input, now_ms: nowMs }),
				),
			markErasureJobBlocked: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().markErasureJobBlocked({ ...input, now_ms: nowMs }),
				),
			retryErasureJob: (id, wsId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().retryErasureJob(id, wsId, nowMs)),
			completeErasureJob: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().completeErasureJob({ ...input, now_ms: nowMs }),
				),
			listErasureJobs: (options) => Effect.sync(() => s().listErasureJobs(options)),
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
			lookupSessionDirectory: (sessionId) =>
				Effect.sync(() => s().lookupSessionDirectory(sessionId)),
			deleteSessionDirectory: (sessionId) =>
				Effect.sync(() => s().deleteSessionDirectory(sessionId)),
			getFile: (id) => Effect.sync(() => s().getFile(id)),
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
			deleteFile: (id) => Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteFile(id, nowMs)),
			listFiles: (options) => Effect.sync(() => s().listFiles(options)),
			listExpiredFiles: (limit) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().listExpiredFiles(nowMs, limit)),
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
			deleteMemoryStoreV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteMemoryStoreV2(id, nowMs)),
			listMemoryStoresV2: (options) => Effect.sync(() => s().listMemoryStoresV2(options)),
			getMemoryV2: (storeId, memoryId) => Effect.sync(() => s().getMemoryV2(storeId, memoryId)),
			getMemoryByPathV2: (storeId, path) => Effect.sync(() => s().getMemoryByPathV2(storeId, path)),
			writeMemoryV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().writeMemoryV2({ ...input, now_ms: nowMs }),
				),
			deleteMemoryV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().deleteMemoryV2({ ...input, now_ms: nowMs }),
				),
			listMemoriesV2: (options) => Effect.sync(() => s().listMemoriesV2(options)),
			registerChannelDirectory: (channelId, wsId) =>
				Effect.sync(() => s().registerChannelDirectory(channelId, wsId)),
			lookupChannelWorkspace: (channelId) =>
				Effect.sync(() => s().lookupChannelWorkspace(channelId)),
			deleteChannelDirectory: (channelId) =>
				Effect.sync(() => s().deleteChannelDirectory(channelId)),
			createChannel: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().createChannel({ ...input, now_ms: nowMs }),
				),
			getChannel: (id, wsId) => Effect.sync(() => s().getChannel(id, wsId)),
			listChannels: (options) => Effect.sync(() => s().listChannels(options)),
			updateChannel: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().updateChannel({ ...input, now_ms: nowMs }),
				),
			deleteChannel: (id, wsId) => Effect.sync(() => s().deleteChannel(id, wsId)),
			claimChannelDelivery: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().claimChannelDelivery({ ...input, now_ms: nowMs }),
				),
			getChannelSession: (wsId, key) => Effect.sync(() => s().getChannelSession(wsId, key)),
			bindChannelSession: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().bindChannelSession({ ...input, now_ms: nowMs }),
				),
			upsertWorkspaceInteraction: (input) =>
				Effect.sync(() => s().upsertWorkspaceInteraction(input)),
			listWorkspaceInteractions: (options) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().listWorkspaceInteractions({ ...options, now_ms: nowMs }),
				),
			listSessionIdsWithPendingInteractions: (wsId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					s().listSessionIdsWithPendingInteractions(wsId, nowMs),
				),
		}
	})
