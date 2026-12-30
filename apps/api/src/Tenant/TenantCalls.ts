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
	| "deleteSessionImages"
	| "createEnvironmentV2"
	| "createAgentV2"
	| "createAgentUnlessNamed"
	| "createArtifactV2"
	| "addArtifactVersionV2"
	| "deleteArtifactV2"
	| "deleteUnusedArtifact"
	| "deleteUnusedArtifactIfVersion"
	| "createMemoryStoreV2"
	| "writeMemoryV2"
	| "commitConsolidation"

const timed = <A>(call: (nowMs: number) => A) => Effect.map(Clock.currentTimeMillis, call)

const stamped =
	<Input extends object, A>(call: (input: Input & { readonly now_ms: number }) => A) =>
	(input: Input) =>
		timed((nowMs) => call({ ...input, now_ms: nowMs }))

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
		timed((nowMs) => s().updateFailureIssue(workspaceId, id, change, nowMs)),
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
	skillUsers: (workspaceId, artifactId) =>
		Effect.sync(() => s().skillUsers(workspaceId, artifactId)),
	saveAgentProfile: (...args) => Effect.sync(() => s().saveAgentProfile(...args)),
	oauthGrant: (...args) => Effect.sync(() => s().oauthGrant(...args)),
	createGoal: (...args) => Effect.sync(() => s().createGoal(...args)),
	listGoals: (...args) => Effect.sync(() => s().listGoals(...args)),
	deleteGoal: (...args) => Effect.sync(() => s().deleteGoal(...args)),
	goalRate: (...args) => Effect.sync(() => s().goalRate(...args)),
	writeHistoryStore: (...args) => Effect.sync(() => s().writeHistoryStore(...args)),
	getHistoryStore: (...args) => Effect.sync(() => s().getHistoryStore(...args)),
	listPeople: (...args) => Effect.sync(() => s().listPeople(...args)),
	listRunIndex: (...args) => Effect.sync(() => s().listRunIndex(...args)),
	groupRunIndex: (filter, groupBy) => Effect.sync(() => s().groupRunIndex(filter, groupBy)),
	listUsageLedgerRows: (filter, options) =>
		Effect.sync(() => s().listUsageLedgerRows(filter, options)),
	listActorUsageRows: (...args) => Effect.sync(() => s().listActorUsageRows(...args)),
	aggregateUsageLedgerSeries: (filter, granularity) =>
		Effect.sync(() => s().aggregateUsageLedgerSeries(filter, granularity)),
	eraseWorkspaceRecords: (wsId) => Effect.sync(() => s().eraseWorkspaceRecords(wsId)),
	getWorkspace: (id) => Effect.sync(() => s().getWorkspace(id)),
	ensureDefaultWorkspace: () => timed((nowMs) => s().ensureDefaultWorkspace(nowMs)),
	updateWorkspace: stamped((input) => s().updateWorkspace(input)),
	archiveWorkspace: (id) => timed((nowMs) => s().archiveWorkspace(id, nowMs)),
	restoreWorkspace: (id) => timed((nowMs) => s().restoreWorkspace(id, nowMs)),
	beginWorkspaceStop: (id) => timed((nowMs) => s().beginWorkspaceStop(id, nowMs)),
	completeWorkspaceStop: (id, requestedAt) =>
		timed((nowMs) => s().completeWorkspaceStop(id, requestedAt, nowMs)),
	beginWorkspaceErasure: (id, allowDefault) =>
		timed((nowMs) => s().beginWorkspaceErasure(id, allowDefault, nowMs)),
	completeWorkspaceErasure: (id, done) =>
		timed((nowMs) => s().completeWorkspaceErasure(id, done, nowMs)),
	listWorkspaces: (options) => timed((nowMs) => s().listWorkspaces({ ...options, now_ms: nowMs })),
	createNamedApiKey: stamped((input) => s().createNamedApiKey(input)),
	getNamedApiKey: (id) => Effect.sync(() => s().getNamedApiKey(id)),
	getNamedApiKeyByHash: (hash) => Effect.sync(() => s().getNamedApiKeyByHash(hash)),
	recordNamedApiKeyUse: (id) => timed((nowMs) => s().recordNamedApiKeyUse(id, nowMs)),
	archiveNamedApiKey: (id) => timed((nowMs) => s().archiveNamedApiKey(id, nowMs)),
	listNamedApiKeys: (options) => Effect.sync(() => s().listNamedApiKeys(options)),
	getAuditChainHead: (wsId) => Effect.sync(() => s().getAuditChainHead(wsId)),
	getWorkspaceBudget: (id) => Effect.sync(() => s().getWorkspaceBudget(id)),
	updateWorkspaceBudget: stamped((input) => s().updateWorkspaceBudget(input)),
	pauseWorkspaceBudget: (id, wsId) => timed((nowMs) => s().pauseWorkspaceBudget(id, wsId, nowMs)),
	resumeWorkspaceBudget: (id, wsId) => timed((nowMs) => s().resumeWorkspaceBudget(id, wsId, nowMs)),
	archiveWorkspaceBudget: (id, wsId) =>
		timed((nowMs) => s().archiveWorkspaceBudget(id, wsId, nowMs)),
	listWorkspaceBudgets: (options) => Effect.sync(() => s().listWorkspaceBudgets(options)),
	workspaceBudgetAdmission: (input) =>
		timed((nowMs) =>
			s().workspaceBudgetAdmission({
				...input,
				now_ms: input.now_ms ?? nowMs,
			}),
		),
	blockingWorkspaceBudget: (input) =>
		timed((nowMs) =>
			s().blockingWorkspaceBudget({
				...input,
				now_ms: input.now_ms ?? nowMs,
			}),
		),
	isRunawayOverWorkspaceBudget: (input) =>
		timed((nowMs) =>
			s().isRunawayOverWorkspaceBudget({
				...input,
				now_ms: input.now_ms ?? nowMs,
			}),
		),
	readTurnContext: (input) =>
		timed((nowMs) =>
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
	getWebhookEndpoint: (id) => timed((nowMs) => s().getWebhookEndpoint(id, nowMs)),
	listWebhookEndpoints: (options) =>
		timed((nowMs) => s().listWebhookEndpoints({ ...options, now_ms: nowMs })),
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
	getVault: (id) => Effect.sync(() => s().getVault(id)),
	updateVault: stamped((input) => s().updateVault(input)),
	archiveVault: stamped((input) => s().archiveVault(input)),
	deleteVault: stamped((input) => s().deleteVault(input)),
	confirmVaultSealed: (id) => timed((nowMs) => s().confirmVaultSealed(id, nowMs)),
	listVaults: (options) => Effect.sync(() => s().listVaults(options)),
	listPendingVaultSeals: () => Effect.sync(() => s().listPendingVaultSeals()),
	getCredential: (id) => Effect.sync(() => s().getCredential(id)),
	getActiveCredentialByUrlClaim: (urlClaim) =>
		Effect.sync(() => s().getActiveCredentialByUrlClaim(urlClaim)),
	listActiveCredentialsInVault: (vaultId) =>
		Effect.sync(() => s().listActiveCredentialsInVault(vaultId)),
	confirmCredentialStored: (input) => Effect.sync(() => s().confirmCredentialStored(input)),
	rotateCredential: stamped((input) => s().rotateCredential(input)),
	updateCredential: stamped((input) => s().updateCredential(input)),
	archiveCredential: stamped((input) => s().archiveCredential(input)),
	deleteCredential: stamped((input) => s().deleteCredential(input)),
	confirmCredentialErased: stamped((input) => s().confirmCredentialErased(input)),
	listCredentials: (options) => Effect.sync(() => s().listCredentials(options)),
	getMcpEventSubscription: (id) => Effect.sync(() => s().getMcpEventSubscription(id)),
	configureMcpEventSubscription: stamped((input) => s().configureMcpEventSubscription(input)),
	listMcpEventSubscriptions: (options) => Effect.sync(() => s().listMcpEventSubscriptions(options)),
	claimMcpEventLease: stamped((input) => s().claimMcpEventLease(input)),
	settleMcpEventLease: stamped((input) => s().settleMcpEventLease(input)),
	expireMcpEventLease: stamped((input) => s().expireMcpEventLease(input)),
	revokeMcpEventSubscription: (id) =>
		timed((nowMs) => s().revokeMcpEventSubscription({ id, now_ms: nowMs })),
	claimMcpEventCleanup: stamped((input) => s().claimMcpEventCleanup(input)),
	settleMcpEventCleanup: stamped((input) => s().settleMcpEventCleanup(input)),
	expireMcpEventCleanup: stamped((input) => s().expireMcpEventCleanup(input)),
	authorizeMcpEventDelivery: stamped((input) => s().authorizeMcpEventDelivery(input)),
	registerFileDirectory: (fileId, wsId) =>
		Effect.sync(() => s().registerFileDirectory(fileId, wsId)),
	lookupFileWorkspace: (fileId) => Effect.sync(() => s().lookupFileWorkspace(fileId)),
	registerEnvironmentDirectory: (envId, wsId) =>
		Effect.sync(() => s().registerEnvironmentDirectory(envId, wsId)),
	lookupEnvironmentWorkspace: (envId) => Effect.sync(() => s().lookupEnvironmentWorkspace(envId)),
	registerAgentDirectory: (agentId, wsId) =>
		Effect.sync(() => s().registerAgentDirectory(agentId, wsId)),
	lookupAgentWorkspace: (agentId) => Effect.sync(() => s().lookupAgentWorkspace(agentId)),
	registerArtifactDirectory: (artifactId, wsId) =>
		Effect.sync(() => s().registerArtifactDirectory(artifactId, wsId)),
	lookupArtifactWorkspace: (artifactId) =>
		Effect.sync(() => s().lookupArtifactWorkspace(artifactId)),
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
	confirmResourceEvent: (...args) => Effect.sync(() => s().confirmResourceEvent(...args)),
	getFile: (id) => Effect.sync(() => s().getFile(id)),
	keepFile: (id) => Effect.sync(() => s().keepFile(id)),
	keepSessionImages: (sessionId) => Effect.sync(() => s().keepSessionImages(sessionId)),
	getFiles: (ids) => Effect.sync(() => s().getFiles(ids)),
	reserveFile: stamped((input) => s().reserveFile(input)),
	expireFileReservation: (id, reservation) =>
		timed((nowMs) => s().expireFileReservation(id, reservation, nowMs)),
	pendingSessionCleanup: (workspace) => Effect.sync(() => s().pendingSessionCleanup(workspace)),
	confirmSessionCleanup: (...input) => Effect.sync(() => s().confirmSessionCleanup(...input)),
	beginRecordErasure: (workspaceId) => Effect.sync(() => s().beginRecordErasure(workspaceId)),
	confirmBytePurge: (kind, id) => Effect.sync(() => s().confirmBytePurge(kind, id)),
	listFiles: (options) => timed((nowMs) => s().listFiles({ ...options, now_ms: nowMs })),
	getEnvironmentV2: (id) => Effect.sync(() => s().getEnvironmentV2(id)),
	updateEnvironmentV2: stamped((input) => s().updateEnvironmentV2(input)),
	setEnvironmentRunnerKey: stamped((input) => s().setEnvironmentRunnerKey(input)),
	archiveEnvironmentV2: stamped((input) => s().archiveEnvironmentV2(input)),
	deleteEnvironmentV2: (id) => timed((nowMs) => s().deleteEnvironmentV2(id, nowMs)),
	listEnvironmentsV2: (options) => Effect.sync(() => s().listEnvironmentsV2(options)),
	pageEnvironmentIds: (workspaceId, after, limit) =>
		Effect.sync(() => s().pageEnvironmentIds(workspaceId, after, limit)),
	getAgentV2: (id) => Effect.sync(() => s().getAgentV2(id)),
	getAgentVersionV2: (agentId, version) =>
		Effect.sync(() => s().getAgentVersionV2(agentId, version)),
	updateAgentV2: stamped((input) => s().updateAgentV2(input)),
	setAgentDraftV2: (input) => Effect.sync(() => s().setAgentDraftV2(input)),
	archiveAgentV2: stamped((input) => s().archiveAgentV2(input)),
	listAgentsV2: (options) => Effect.sync(() => s().listAgentsV2(options)),
	listAgentVersionsV2: (options) => Effect.sync(() => s().listAgentVersionsV2(options)),
	getArtifactV2: (id) => Effect.sync(() => s().getArtifactV2(id)),
	getArtifactVersionV2: (artifactId, version) =>
		Effect.sync(() => s().getArtifactVersionV2(artifactId, version)),
	reserveArtifactV2: stamped((input) => s().reserveArtifactV2(input)),
	expireArtifactReservationV2: (id, reservation) =>
		timed((nowMs) => s().expireArtifactReservationV2(id, reservation, nowMs)),
	listArtifactsV2: (options) => Effect.sync(() => s().listArtifactsV2(options)),
	listArtifactVersionsV2: (options) => Effect.sync(() => s().listArtifactVersionsV2(options)),
	getMemoryStoreV2: (id) => Effect.sync(() => s().getMemoryStoreV2(id)),
	updateMemoryStoreV2: stamped((input) => s().updateMemoryStoreV2(input)),
	archiveMemoryStoreV2: stamped((input) => s().archiveMemoryStoreV2(input)),
	deleteMemoryStorePage: (workspaceId, after, limit) =>
		timed((nowMs) => s().deleteMemoryStorePage(workspaceId, after, limit, nowMs)),
	deleteMemoryStoreV2: (id) => timed((nowMs) => s().deleteMemoryStoreV2(id, nowMs)),
	listMemoryStoresV2: (options) => Effect.sync(() => s().listMemoryStoresV2(options)),
	getMemoryV2: (storeId, memoryId) => Effect.sync(() => s().getMemoryV2(storeId, memoryId)),
	getMemoryByPathV2: (storeId, path, includeDeleted) =>
		Effect.sync(() => s().getMemoryByPathV2(storeId, path, includeDeleted)),
	consolidationSources: (input) => Effect.sync(() => s().consolidationSources(input)),
	deleteMemoryV2: stamped((input) => s().deleteMemoryV2(input)),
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
	recordRunIndex: (row) => timed((nowMs) => s().recordRunIndex(row, nowMs)),
	claimRun: (input) => timed((nowMs) => s().claimRun(input, nowMs)),
	createWorkspace: stamped((input) => s().createWorkspace(input)),
	appendAuditChainRecord: (input) => Effect.sync(() => s().appendAuditChainRecord(input)),
	createWorkspaceBudget: stamped((input) => s().createWorkspaceBudget(input)),
	settleWorkspaceBudgets: (input) => Effect.sync(() => s().settleWorkspaceBudgets(input)),
	createEvalRun: (...args) => Effect.sync(() => s().createEvalRun(...args)),
	createWebhookEndpoint: (input) =>
		timed((nowMs) => s().createWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs })),
	updateWebhookEndpoint: (input) =>
		timed((nowMs) => s().updateWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs })),
	pauseWebhookEndpoint: (id, wsId, nowMs) =>
		timed((clockNow) => s().pauseWebhookEndpoint(id, wsId, nowMs ?? clockNow)),
	resumeWebhookEndpoint: (id, wsId, nowMs) =>
		timed((clockNow) => s().resumeWebhookEndpoint(id, wsId, nowMs ?? clockNow)),
	rotateWebhookSecret: (input) => Effect.sync(() => s().rotateWebhookSecret(input)),
	recordWebhookOutcome: stamped((input) => s().recordWebhookOutcome(input)),
	deleteWebhookEndpoint: (id, wsId) => timed((nowMs) => s().deleteWebhookEndpoint(id, wsId, nowMs)),
	createVault: stamped((input) => s().createVault(input)),
	createCredential: stamped((input) => s().createCredential(input)),
	createFile: stamped((input) => s().createFile(input)),
	eraseWorkspaceBytePage: (workspaceId) =>
		timed((now) => s().eraseWorkspaceBytePage(workspaceId, now)),
	deleteFile: (id) => timed((nowMs) => s().deleteFile(id, nowMs)),
	deleteSessionImages: (sessionId) => timed((nowMs) => s().deleteSessionImages(sessionId, nowMs)),
	createEnvironmentV2: stamped((input) => s().createEnvironmentV2(input)),
	createAgentUnlessNamed: stamped((input) => s().createAgentV2({ ...input, guard_name: true })),
	createAgentV2: stamped((input) => s().createAgentV2(input)),
	createArtifactV2: stamped((input) => s().createArtifactV2(input)),
	addArtifactVersionV2: stamped((input) => s().addArtifactVersionV2(input)),
	deleteArtifactV2: (id) => timed((nowMs) => s().deleteArtifactV2(id, nowMs)),
	deleteUnusedArtifact: (workspaceId, id) =>
		timed((nowMs) => s().deleteUnusedArtifact(workspaceId, id, nowMs)),
	deleteUnusedArtifactIfVersion: (workspaceId, id, expectedVersion) =>
		timed((nowMs) => s().deleteUnusedArtifactIfVersion(workspaceId, id, expectedVersion, nowMs)),
	createMemoryStoreV2: stamped((input) => s().createMemoryStoreV2(input)),
	writeMemoryV2: stamped((input) => s().writeMemoryV2(input)),
	commitConsolidation: (input) =>
		timed((nowMs) =>
			s().commitConsolidation({
				...input,
				write: input.write === null ? null : { ...input.write, now_ms: nowMs },
			}),
		),
})
