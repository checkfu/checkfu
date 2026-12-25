import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { sha256Hex } from "../Sha256Hex.ts"
import type { TenantObjectShape } from "./Tenant.do.ts"
import type { TenantStore } from "./TenantStore.ts"

/** The calls around which a tenant's object also sets an alarm. It has to write each of them itself. */
type TenantAlarmCall =
	| "recordListingRows"
	| "insertAuditChainRow"
	| "recordUsageSettlement"
	| "recordTimeUsage"
	| "recordRunIndex"
	| "claimRun"
	| "createWorkspace"
	| "appendAuditChainRecord"
	| "createWorkspaceBudget"
	| "settleWorkspaceBudgets"
	| "createEvalRun"
	| "createWebhookEndpoint"
	| "updateWebhookEndpoint"
	| "pauseWebhookEndpoint"
	| "resumeWebhookEndpoint"
	| "rotateWebhookSecret"
	| "recordWebhookOutcome"
	| "deleteWebhookEndpoint"
	| "createVault"
	| "createCredential"
	| "createFile"
	| "eraseWorkspaceBytePage"
	| "deleteFile"
	| "createEnvironmentV2"
	| "createAgentV2"
	| "createArtifactV2"
	| "addArtifactVersionV2"
	| "deleteArtifactV2"
	| "createMemoryStoreV2"
	| "writeMemoryV2"
	| "commitConsolidation"

/** The calls a tenant's object answers from its store alone. */
export const tenantCalls = (s: () => TenantStore): Omit<TenantObjectShape, TenantAlarmCall> => ({
	verifyApiKey: (rawKey) =>
		Effect.promise(async () => s().verifyApiKeyHash(await sha256Hex(rawKey))),
	cutSessionTokens: (sessionId, notBefore) =>
		Effect.sync(() => s().cutSessionTokens(sessionId, notBefore)),
	sessionTokensNotBefore: (sessionId) => Effect.sync(() => s().sessionTokensNotBefore(sessionId)),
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
	pageListingRows: (filter, after, limit) =>
		Effect.sync(() => s().pageListingRows(filter, after, limit)),
	getListingRow: (kind, id, wsId) => Effect.sync(() => s().getListingRow(kind, id, wsId)),
	getListingAgentId: (id, wsId) => Effect.sync(() => s().getListingAgentId(id, wsId)),
	listAuditChainRows: (wsId, options) => Effect.sync(() => s().listAuditChainRows(wsId, options)),
	listAuditChainRowsChronological: (wsId, options) =>
		Effect.sync(() => s().listAuditChainRowsChronological(wsId, options)),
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
	listRunIndex: (filter, after, limit) => Effect.sync(() => s().listRunIndex(filter, after, limit)),
	groupRunIndex: (filter, groupBy) => Effect.sync(() => s().groupRunIndex(filter, groupBy)),
	listUsageLedgerRows: (filter, options) =>
		Effect.sync(() => s().listUsageLedgerRows(filter, options)),
	aggregateUsageLedgerSeries: (filter, granularity) =>
		Effect.sync(() => s().aggregateUsageLedgerSeries(filter, granularity)),
	eraseWorkspaceRecords: (wsId) => Effect.sync(() => s().eraseWorkspaceRecords(wsId)),
	getWorkspace: (id) => Effect.sync(() => s().getWorkspace(id)),
	ensureDefaultWorkspace: () =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().ensureDefaultWorkspace(nowMs)),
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
	getWorkspaceBudget: (id) => Effect.sync(() => s().getWorkspaceBudget(id)),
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
	getEvalRun: (...args) => Effect.sync(() => s().getEvalRun(...args)),
	completeEvalRun: (...args) => Effect.sync(() => s().completeEvalRun(...args)),
	keepEvalCaseGrades: (...args) => Effect.sync(() => s().keepEvalCaseGrades(...args)),
	registerWebhookDirectory: (webhookId, wsId) =>
		Effect.sync(() => s().registerWebhookDirectory(webhookId, wsId)),
	lookupWebhookWorkspace: (webhookId) => Effect.sync(() => s().lookupWebhookWorkspace(webhookId)),
	getWebhookEndpoint: (id) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().getWebhookEndpoint(id, nowMs)),
	expirePreviousWebhookSecret: (id, forRev) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().expirePreviousWebhookSecret(id, forRev, nowMs),
		),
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
	updateVault: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().updateVault({ ...input, now_ms: nowMs })),
	archiveVault: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().archiveVault({ ...input, now_ms: nowMs })),
	deleteVault: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteVault({ ...input, now_ms: nowMs })),
	confirmVaultSealed: (id) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().confirmVaultSealed(id, nowMs)),
	listVaults: (options) => Effect.sync(() => s().listVaults(options)),
	listPendingVaultSeals: () => Effect.sync(() => s().listPendingVaultSeals()),
	getCredential: (id) => Effect.sync(() => s().getCredential(id)),
	getActiveCredentialByUrlClaim: (urlClaim) =>
		Effect.sync(() => s().getActiveCredentialByUrlClaim(urlClaim)),
	listActiveCredentialsInVault: (vaultId) =>
		Effect.sync(() => s().listActiveCredentialsInVault(vaultId)),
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
	listMcpEventSubscriptions: (options) => Effect.sync(() => s().listMcpEventSubscriptions(options)),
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
	lookupEnvironmentWorkspace: (envId) => Effect.sync(() => s().lookupEnvironmentWorkspace(envId)),
	deleteEnvironmentDirectory: (envId) => Effect.sync(() => s().deleteEnvironmentDirectory(envId)),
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
	lookupSessionDirectory: (sessionId) => Effect.sync(() => s().lookupSessionDirectory(sessionId)),
	deleteSessionDirectory: (sessionId) => Effect.sync(() => s().deleteSessionDirectory(sessionId)),
	registerAutomationDirectory: (automationId, wsId) =>
		Effect.sync(() => s().registerAutomationDirectory(automationId, wsId)),
	lookupAutomationWorkspace: (automationId) =>
		Effect.sync(() => s().lookupAutomationWorkspace(automationId)),
	deleteAutomationDirectory: (automationId) =>
		Effect.sync(() => s().deleteAutomationDirectory(automationId)),
	getFile: (id) => Effect.sync(() => s().getFile(id)),
	getFiles: (ids) => Effect.sync(() => s().getFiles(ids)),
	reserveFile: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().reserveFile({ ...input, now_ms: nowMs })),
	expireFileReservation: (id, reservation) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().expireFileReservation(id, reservation, nowMs),
		),
	pendingSessionCleanup: (workspace) => Effect.sync(() => s().pendingSessionCleanup(workspace)),
	confirmSessionCleanup: (workspace, id) =>
		Effect.sync(() => s().confirmSessionCleanup(workspace, id)),
	beginRecordErasure: (workspaceId) => Effect.sync(() => s().beginRecordErasure(workspaceId)),
	confirmBytePurge: (kind, id) => Effect.sync(() => s().confirmBytePurge(kind, id)),
	listFiles: (options) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().listFiles({ ...options, now_ms: nowMs })),
	getEnvironmentV2: (id) => Effect.sync(() => s().getEnvironmentV2(id)),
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
	updateAgentV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().updateAgentV2({ ...input, now_ms: nowMs })),
	setAgentDraftV2: (input) => Effect.sync(() => s().setAgentDraftV2(input)),
	archiveAgentV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().archiveAgentV2({ ...input, now_ms: nowMs })),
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
	publishArtifactV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().publishArtifactV2({ ...input, now_ms: nowMs }),
		),
	unpublishArtifactV2: (id) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().unpublishArtifactV2(id, nowMs)),
	listArtifactsV2: (options) => Effect.sync(() => s().listArtifactsV2(options)),
	listArtifactVersionsV2: (options) => Effect.sync(() => s().listArtifactVersionsV2(options)),
	getMemoryStoreV2: (id) => Effect.sync(() => s().getMemoryStoreV2(id)),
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
	consolidationSources: (input) => Effect.sync(() => s().consolidationSources(input)),
	deleteMemoryV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteMemoryV2({ ...input, now_ms: nowMs })),
	pageMemoryIndex: (options) => Effect.sync(() => s().pageMemoryIndex(options)),
	claimAutomationResourceRefs: (input) => Effect.sync(() => s().claimAutomationResourceRefs(input)),
	clearAutomationResourceRefs: (automationId) =>
		Effect.sync(() => s().clearAutomationResourceRefs(automationId)),
})

/** Every call answered from the store alone, for a tenant without an object and so without alarms. */
export const tenantCallsWithoutAlarms = (s: () => TenantStore): TenantObjectShape => ({
	...tenantCalls(s),
	recordListingRows: (...args) => Effect.sync(() => s().recordListingRows(...args)),
	insertAuditChainRow: (row) => Effect.sync(() => s().insertAuditChainRow(row)),
	recordUsageSettlement: (entry) => Effect.sync(() => s().recordUsageSettlement(entry).alerts),
	recordTimeUsage: (entry) => Effect.sync(() => s().recordTimeUsage(entry).alerts),
	recordRunIndex: (row) =>
		Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
			Effect.sync(() => s().recordRunIndex(row, nowMs)),
		),
	claimRun: (input) => Effect.map(Clock.currentTimeMillis, (nowMs) => s().claimRun(input, nowMs)),
	createWorkspace: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().createWorkspace({ ...input, now_ms: nowMs }),
		),
	appendAuditChainRecord: (input) => Effect.sync(() => s().appendAuditChainRecord(input)),
	createWorkspaceBudget: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().createWorkspaceBudget({ ...input, now_ms: nowMs }),
		),
	settleWorkspaceBudgets: (input) => Effect.sync(() => s().settleWorkspaceBudgets(input)),
	createEvalRun: (...args) => Effect.sync(() => s().createEvalRun(...args)),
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
	recordWebhookOutcome: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().recordWebhookOutcome({ ...input, now_ms: nowMs }),
		),
	deleteWebhookEndpoint: (id, wsId) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteWebhookEndpoint(id, wsId, nowMs)),
	createVault: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().createVault({ ...input, now_ms: nowMs })),
	createCredential: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().createCredential({ ...input, now_ms: nowMs }),
		),
	createFile: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().createFile({ ...input, now_ms: nowMs })),
	eraseWorkspaceBytePage: (workspaceId) =>
		Effect.map(Clock.currentTimeMillis, (now) => s().eraseWorkspaceBytePage(workspaceId, now)),
	deleteFile: (id) => Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteFile(id, nowMs)),
	createEnvironmentV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().createEnvironmentV2({ ...input, now_ms: nowMs }),
		),
	createAgentV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().createAgentV2({ ...input, now_ms: nowMs })),
	createArtifactV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().createArtifactV2({ ...input, now_ms: nowMs }),
		),
	addArtifactVersionV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().addArtifactVersionV2({ ...input, now_ms: nowMs }),
		),
	deleteArtifactV2: (id) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().deleteArtifactV2(id, nowMs)),
	createMemoryStoreV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().createMemoryStoreV2({ ...input, now_ms: nowMs }),
		),
	writeMemoryV2: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => s().writeMemoryV2({ ...input, now_ms: nowMs })),
	commitConsolidation: (input) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			s().commitConsolidation({
				...input,
				write: input.write === null ? null : { ...input.write, now_ms: nowMs },
			}),
		),
})
