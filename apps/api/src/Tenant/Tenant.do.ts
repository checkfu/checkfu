import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { AUDIT_RETENTION_MS, makeTenantStore, sha256Hex } from "./TenantStore.ts"
import type {
	AgentRecord,
	ApiKeyRecord,
	AuditEventRecord,
	BudgetRecord,
	EnvironmentRecord,
	PageResult,
	SessionIndexRecord,
	TenantAgentCreateResult,
	TenantAgentMutationResult,
	TenantAgentPage,
	TenantAgentRecord,
	TenantAgentVersionPage,
	TenantAgentVersionRecord,
	TenantArtifactMutationResult,
	TenantArtifactPage,
	TenantArtifactPublicAccess,
	TenantArtifactRecord,
	TenantArtifactReserveResult,
	TenantArtifactVersionPage,
	TenantArtifactVersionRecord,
	TenantAuditChainAppendInput,
	TenantAuditChainAppendResult,
	TenantAuditChainHeadRecord,
	TenantAuditChainRow,
	TenantBudgetMutationResult,
	TenantChannelMode,
	TenantChannelRecord,
	TenantChannelStatus,
	TenantChannelType,
	TenantCredentialCreateResult,
	TenantCredentialMutationResult,
	TenantCredentialPage,
	TenantCredentialRecord,
	TenantEnvironmentCreateResult,
	TenantEnvironmentMutationResult,
	TenantEnvironmentPage,
	TenantEnvironmentRecord,
	TenantErasureJobPage,
	TenantErasureJobRecord,
	TenantErasureMutationResult,
	TenantErasureScopeKind,
	TenantErasureStage,
	TenantFileCreateResult,
	TenantFilePage,
	TenantFileRecord,
	TenantFileReserveResult,
	TenantInteractionRecord,
	TenantInteractionStatus,
	UpsertTenantInteractionInput,
	TenantListingEntry,
	TenantListingFilter,
	TenantListingMemoryMount,
	TenantListingUpsertRow,
	TenantMcpEventAuthorizeResult,
	TenantMcpEventConfiguration,
	TenantMcpEventLease,
	TenantMcpEventSubscriptionRecord,
	TenantMemoryDeleteResult,
	TenantMemoryPage,
	TenantMemoryRecord,
	TenantMemoryStoreCreateResult,
	TenantMemoryStoreMutationResult,
	TenantMemoryStorePage,
	TenantMemoryStoreRecord,
	TenantMemoryWritePrecondition,
	TenantMemoryWriteResult,
	TenantMetaRecord,
	TenantNamedApiKeyPage,
	TenantNamedApiKeyRecord,
	TenantStore,
	TenantUsageLedgerFilter,
	TenantUsageLedgerRow,
	TenantUsageListResult,
	TenantVaultCreateResult,
	TenantVaultEndResult,
	TenantVaultPage,
	TenantVaultRecord,
	TenantVaultUpdateResult,
	TenantWebhookCreateResult,
	TenantWebhookEndpointRecord,
	TenantWebhookMutationResult,
	TenantWebhookOutcomeKind,
	TenantWebhookPage,
	TenantWebhookRotateResult,
	TenantWebhookSubscriptionEntry,
	TenantWorkspaceBudgetAction,
	TenantWorkspaceBudgetMetric,
	TenantWorkspaceBudgetPage,
	TenantWorkspaceBudgetRecord,
	TenantWorkspaceBudgetScopeKind,
	TenantWorkspaceBudgetWindowKind,
	TenantWorkspaceCreateResult,
	TenantWorkspaceMutationResult,
	TenantWorkspacePage,
	TenantWorkspaceRecord,
	UsageSettlementItem,
	UsageSettlementOutcome,
} from "./TenantStore.ts"

const AUDIT_PRUNE_JOB_ID = "tenant:audit-retention-prune"
const AUDIT_PRUNE_JOB_KIND = "audit_retention_prune"
const AUDIT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
const WEBHOOK_EXPIRE_SECRET_JOB_KIND = "webhook_expire_secret"
const webhookExpireSecretJobId = (webhookId: string): string =>
	`tenant:webhook-expire-secret:${webhookId}`
const decodeWebhookExpirePayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			webhookId: Schema.String,
			forRevision: Schema.Finite,
		}),
	),
)

export type TenantObjectShape = {
	readonly ensureTenant: (tenantId: string, name?: string) => Effect.Effect<TenantMetaRecord>
	readonly ensureDefaultEnvironment: (tenantId: string) => Effect.Effect<EnvironmentRecord>
	readonly verifyApiKey: (rawKey: string) => Effect.Effect<ApiKeyRecord | null>
	readonly createApiKey: (input: {
		readonly id: string
		readonly prefix: string
		readonly rawKey: string
		readonly name: string
		readonly scopesJson?: string
		readonly expiresAt?: number | null
	}) => Effect.Effect<ApiKeyRecord>
	readonly revokeApiKey: (id: string) => Effect.Effect<boolean>
	readonly putAgent: (input: {
		readonly id: string
		readonly name: string
		readonly harness: string
		readonly model: string
		readonly configJson: string
	}) => Effect.Effect<AgentRecord>
	readonly getAgent: (id: string) => Effect.Effect<AgentRecord | null>
	readonly listAgents: (options?: {
		readonly includeArchived?: boolean
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<PageResult<AgentRecord>>
	readonly putEnvironment: (input: {
		readonly id: string
		readonly name: string
		readonly configJson: string
	}) => Effect.Effect<EnvironmentRecord>
	readonly getEnvironment: (id: string) => Effect.Effect<EnvironmentRecord | null>
	readonly createSessionIndex: (input: {
		readonly id: string
		readonly agentId: string
		readonly environmentId: string
		readonly title?: string | null
		readonly reuseKey?: string | null
		readonly metadataJson?: string
	}) => Effect.Effect<SessionIndexRecord>
	readonly getSessionIndex: (id: string) => Effect.Effect<SessionIndexRecord | null>
	readonly findActiveSessionByReuseKey: (
		reuseKey: string,
	) => Effect.Effect<SessionIndexRecord | null>
	readonly syncSessionStatus: (input: {
		readonly sessionId: string
		readonly status: string
		readonly turn: number
		readonly syncedAt: number
	}) => Effect.Effect<boolean>
	readonly listSessionsIndex: (options?: {
		readonly agentId?: string
		readonly includeArchived?: boolean
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<PageResult<SessionIndexRecord>>
	readonly putBudget: (input: {
		readonly id: string
		readonly scopeKind: BudgetRecord["scopeKind"]
		readonly scopeResourceId: string
		readonly metric: BudgetRecord["metric"]
		readonly windowKind: BudgetRecord["windowKind"]
		readonly hardLimit: number
		readonly action: BudgetRecord["action"]
		readonly status?: BudgetRecord["status"]
	}) => Effect.Effect<BudgetRecord>
	readonly isBlockedByBudget: (input: {
		readonly agentId: string
		readonly sessionId: string
	}) => Effect.Effect<boolean>
	readonly settleUsageBatch: (
		items: ReadonlyArray<UsageSettlementItem>,
	) => Effect.Effect<UsageSettlementOutcome>
	readonly appendAuditEvent: (input: {
		readonly id: string
		readonly actor: string
		readonly action: string
		readonly resourceKind: string
		readonly resourceId: string
		readonly detailsJson?: string
	}) => Effect.Effect<AuditEventRecord>
	readonly listAuditEvents: (options?: {
		readonly limit?: number
		readonly afterSeq?: number
	}) => Effect.Effect<ReadonlyArray<AuditEventRecord>>
	readonly recordListingRows: (
		rows: ReadonlyArray<TenantListingUpsertRow>,
		memoryMounts: ReadonlyArray<TenantListingMemoryMount>,
	) => Effect.Effect<void>
	readonly pageListingRows: (
		filter: TenantListingFilter,
		after: TenantListingEntry | undefined,
		limit: number,
	) => Effect.Effect<ReadonlyArray<TenantListingEntry>>
	readonly getListingRow: (
		kind: string,
		id: string,
		workspaceId?: string,
	) => Effect.Effect<TenantListingEntry | null>
	readonly insertAuditChainRow: (row: TenantAuditChainRow) => Effect.Effect<void>
	readonly listAuditChainRows: (
		workspaceId: string,
		options?: { readonly action?: string; readonly limit?: number; readonly page?: string },
	) => Effect.Effect<{
		readonly records: ReadonlyArray<TenantAuditChainRow>
		readonly next_page: string | null
	}>
	readonly listAuditChainRowsChronological: (
		workspaceId: string,
		action?: string,
	) => Effect.Effect<ReadonlyArray<TenantAuditChainRow>>
	readonly deleteAuditChainRowsByWorkspace: (workspaceId: string) => Effect.Effect<number>
	readonly recordUsageLedgerRow: (entry: TenantUsageLedgerRow) => Effect.Effect<void>
	readonly listUsageLedgerRows: (
		filter: TenantUsageLedgerFilter,
		options?: { readonly limit?: number; readonly page?: string },
	) => Effect.Effect<TenantUsageListResult>
	readonly listUsageLedgerRowsChronological: (
		filter: TenantUsageLedgerFilter,
	) => Effect.Effect<ReadonlyArray<TenantUsageLedgerRow>>
	readonly deleteUsageLedgerRowsBySession: (
		workspaceId: string,
		sessionId: string,
	) => Effect.Effect<number>
	readonly deleteUsageLedgerRowsByWorkspace: (workspaceId: string) => Effect.Effect<number>

	// --- Control Plane (Workspaces, Named API Keys, Audit Chain, Budgets, Erasure, Webhooks) ---
	readonly getWorkspace: (id: string) => Effect.Effect<TenantWorkspaceRecord | null>
	readonly ensureDefaultWorkspace: () => Effect.Effect<TenantWorkspaceRecord>
	readonly createWorkspace: (input: {
		readonly id: string
		readonly name: string
		readonly description: string
		readonly metadata_json: string
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
	}) => Effect.Effect<TenantWorkspaceCreateResult>
	readonly updateWorkspace: (input: {
		readonly id: string
		readonly name: string | null
		readonly description: string | null
		readonly metadata_json: string | null
	}) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly archiveWorkspace: (id: string) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly restoreWorkspace: (id: string) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly beginWorkspaceErasure: (
		id: string,
		allowDefault?: boolean,
	) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly completeWorkspaceErasure: (id: string) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly listWorkspaces: (options?: {
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<TenantWorkspacePage>

	readonly createNamedApiKey: (input: {
		readonly id: string
		readonly name: string
		readonly hint: string
		readonly secret_hash: string
		readonly workspace_id: string
	}) => Effect.Effect<TenantNamedApiKeyRecord>
	readonly getNamedApiKey: (id: string) => Effect.Effect<TenantNamedApiKeyRecord | null>
	readonly getNamedApiKeyByHash: (
		secretHash: string,
	) => Effect.Effect<TenantNamedApiKeyRecord | null>
	readonly archiveNamedApiKey: (id: string) => Effect.Effect<TenantNamedApiKeyRecord | null>
	readonly listNamedApiKeys: (options?: {
		readonly include_archived?: boolean
		readonly workspace_id?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<TenantNamedApiKeyPage>

	readonly getAuditChainHead: (workspaceId: string) => Effect.Effect<TenantAuditChainHeadRecord>
	readonly appendAuditChainRecord: (
		input: TenantAuditChainAppendInput,
	) => Effect.Effect<TenantAuditChainAppendResult>

	readonly getWorkspaceBudget: (id: string) => Effect.Effect<TenantWorkspaceBudgetRecord | null>
	readonly createWorkspaceBudget: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly scope_kind: TenantWorkspaceBudgetScopeKind
		readonly scope_resource_id: string
		readonly metric: TenantWorkspaceBudgetMetric
		readonly window_kind: TenantWorkspaceBudgetWindowKind
		readonly soft_limit: number
		readonly hard_limit: number
		readonly action: TenantWorkspaceBudgetAction
		readonly period_key: string
	}) => Effect.Effect<TenantBudgetMutationResult>
	readonly updateWorkspaceBudget: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly soft_limit: number
		readonly hard_limit: number
		readonly action: TenantWorkspaceBudgetAction
	}) => Effect.Effect<TenantBudgetMutationResult>
	readonly pauseWorkspaceBudget: (
		id: string,
		workspaceId: string,
	) => Effect.Effect<TenantBudgetMutationResult>
	readonly resumeWorkspaceBudget: (
		id: string,
		workspaceId: string,
	) => Effect.Effect<TenantBudgetMutationResult>
	readonly archiveWorkspaceBudget: (
		id: string,
		workspaceId: string,
	) => Effect.Effect<TenantBudgetMutationResult>
	readonly listWorkspaceBudgets: (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<TenantWorkspaceBudgetPage>
	readonly getMatchingActiveBudgetIds: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly session_id: string
		readonly max_count?: number
	}) => Effect.Effect<ReadonlyArray<string>>
	readonly recordWorkspaceBudgetSpend: (input: {
		readonly budget_id: string
		readonly workspace_id: string
		readonly request_id: string
		readonly period_key: string
		readonly period_order?: number
		readonly delta_units: number
		readonly now_ms?: number
	}) => Effect.Effect<boolean>
	readonly isBlockedByWorkspaceBudget: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly session_id: string
		readonly now_ms?: number
	}) => Effect.Effect<boolean>
	readonly isRunawayOverWorkspaceBudget: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly session_id: string
		readonly now_ms?: number
	}) => Effect.Effect<boolean>

	readonly getErasureJob: (id: string) => Effect.Effect<TenantErasureJobRecord | null>
	readonly openErasureJob: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly scope_kind: TenantErasureScopeKind
		readonly target_session_id: string
	}) => Effect.Effect<TenantErasureMutationResult>
	readonly advanceErasureJobStage: (input: {
		readonly id: string
		readonly stage: TenantErasureStage
		readonly objects_purged: number
		readonly storage_purged: number
		readonly index_purged: number
	}) => Effect.Effect<TenantErasureMutationResult>
	readonly markErasureJobBlocked: (input: {
		readonly id: string
		readonly reason: string
	}) => Effect.Effect<TenantErasureMutationResult>
	readonly retryErasureJob: (
		id: string,
		workspaceId: string,
	) => Effect.Effect<TenantErasureMutationResult>
	readonly completeErasureJob: (input: {
		readonly id: string
		readonly objects_purged: number
		readonly storage_purged: number
		readonly index_purged: number
	}) => Effect.Effect<TenantErasureMutationResult>
	readonly listErasureJobs: (options: {
		readonly workspace_id: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<TenantErasureJobPage>

	readonly registerWebhookDirectory: (webhookId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupWebhookWorkspace: (webhookId: string) => Effect.Effect<string | null>
	readonly getWebhookEndpoint: (id: string) => Effect.Effect<TenantWebhookEndpointRecord | null>
	readonly createWebhookEndpoint: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly url: string
		readonly description: string
		readonly event_types: string
		readonly secret_salt: string
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
		readonly now_ms?: number
	}) => Effect.Effect<TenantWebhookCreateResult>
	readonly updateWebhookEndpoint: (input: {
		readonly id: string
		readonly workspace_id?: string
		readonly url: string | null
		readonly description: string | null
		readonly event_types: string | null
		readonly reactivate: boolean
		readonly now_ms?: number
	}) => Effect.Effect<TenantWebhookMutationResult>
	readonly pauseWebhookEndpoint: (
		id: string,
		workspaceId?: string,
		nowMs?: number,
	) => Effect.Effect<TenantWebhookMutationResult>
	readonly resumeWebhookEndpoint: (
		id: string,
		workspaceId?: string,
		nowMs?: number,
	) => Effect.Effect<TenantWebhookMutationResult>
	readonly rotateWebhookSecret: (input: {
		readonly id: string
		readonly workspace_id?: string
		readonly next_secret_salt: string
		readonly rotated_at: number
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
	}) => Effect.Effect<TenantWebhookRotateResult>
	readonly expirePreviousWebhookSecret: (
		id: string,
		forRevision: number,
	) => Effect.Effect<TenantWebhookEndpointRecord | null>
	readonly recordWebhookOutcome: (input: {
		readonly id: string
		readonly outcome_id: string
		readonly definition_revision: number
		readonly outcome: TenantWebhookOutcomeKind
		readonly observed_at: number
	}) => Effect.Effect<TenantWebhookEndpointRecord | null>
	readonly deleteWebhookEndpoint: (
		id: string,
		workspaceId?: string,
	) => Effect.Effect<TenantWebhookMutationResult>
	readonly listWebhookEndpoints: (options: {
		readonly workspace_id: string
		readonly id?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<TenantWebhookPage>
	readonly getWebhookSubscriptionAt: (
		webhookId: string,
		occurredAt: number,
	) => Effect.Effect<TenantWebhookSubscriptionEntry | null>
	readonly listWebhookSubscriptionHistory: (
		webhookId: string,
	) => Effect.Effect<ReadonlyArray<TenantWebhookSubscriptionEntry>>

	// --- Vaults, Credentials, and MCP Event Subscriptions ---
	readonly registerVaultDirectory: (vaultId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupVaultWorkspace: (vaultId: string) => Effect.Effect<string | null>
	readonly registerMcpEventSubscriptionDirectory: (
		subscriptionId: string,
		workspaceId: string,
	) => Effect.Effect<void>
	readonly lookupMcpEventSubscriptionWorkspace: (
		subscriptionId: string,
	) => Effect.Effect<string | null>
	readonly deleteMcpEventSubscriptionDirectory: (subscriptionId: string) => Effect.Effect<void>
	readonly getVault: (id: string) => Effect.Effect<TenantVaultRecord | null>
	readonly createVault: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly display_name: string
		readonly metadata_json: string
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
	}) => Effect.Effect<TenantVaultCreateResult>
	readonly updateVault: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly expected_configuration_version?: number
		readonly display_name?: string
		readonly metadata_json?: string
	}) => Effect.Effect<TenantVaultUpdateResult>
	readonly archiveVault: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly expected_configuration_version?: number
	}) => Effect.Effect<TenantVaultEndResult>
	readonly deleteVault: (input: {
		readonly id: string
		readonly workspace_id: string
	}) => Effect.Effect<TenantVaultEndResult>
	readonly confirmVaultSealed: (id: string) => Effect.Effect<TenantVaultRecord | null>
	readonly listVaults: (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly page?: string
	}) => Effect.Effect<TenantVaultPage>
	readonly listPendingVaultSeals: () => Effect.Effect<ReadonlyArray<TenantVaultRecord>>
	readonly getCredential: (id: string) => Effect.Effect<TenantCredentialRecord | null>
	readonly getActiveCredentialByUrlClaim: (
		urlClaim: string,
	) => Effect.Effect<TenantCredentialRecord | null>
	readonly listActiveCredentialsInVault: (
		vaultId: string,
	) => Effect.Effect<ReadonlyArray<TenantCredentialRecord>>
	readonly createCredential: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly vault_id: string
		readonly auth_json: string
		readonly display_name: string | null
		readonly url_claim: string
		readonly metadata_json: string
		readonly max_credentials: number
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
	}) => Effect.Effect<TenantCredentialCreateResult>
	readonly confirmCredentialStored: (input: {
		readonly vault_id: string
		readonly credential_id: string
	}) => Effect.Effect<TenantCredentialRecord | null>
	readonly rotateCredential: (input: {
		readonly vault_id: string
		readonly credential_id: string
	}) => Effect.Effect<TenantCredentialMutationResult>
	readonly updateCredential: (input: {
		readonly vault_id: string
		readonly credential_id: string
		readonly display_name?: string | null
		readonly metadata_json?: string
	}) => Effect.Effect<TenantCredentialMutationResult>
	readonly archiveCredential: (input: {
		readonly vault_id: string
		readonly credential_id: string
	}) => Effect.Effect<TenantCredentialMutationResult>
	readonly deleteCredential: (input: {
		readonly vault_id: string
		readonly credential_id: string
	}) => Effect.Effect<TenantCredentialMutationResult>
	readonly confirmCredentialErased: (input: {
		readonly vault_id: string
		readonly credential_id: string
	}) => Effect.Effect<TenantCredentialRecord | null>
	readonly listCredentials: (options: {
		readonly workspace_id: string
		readonly vault_id: string
		readonly include_archived?: boolean
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly page?: string
	}) => Effect.Effect<TenantCredentialPage>
	readonly listPendingCredentialErasures: () => Effect.Effect<ReadonlyArray<TenantCredentialRecord>>
	readonly getMcpEventSubscription: (
		id: string,
	) => Effect.Effect<TenantMcpEventSubscriptionRecord | null>
	readonly configureMcpEventSubscription: (input: {
		readonly id: string
		readonly configuration: TenantMcpEventConfiguration
	}) => Effect.Effect<{
		readonly configured: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord
	}>
	readonly listMcpEventSubscriptions: (options: {
		readonly workspace_id: string
		readonly automation_id?: string
	}) => Effect.Effect<ReadonlyArray<TenantMcpEventSubscriptionRecord>>
	readonly claimMcpEventLease: (input: {
		readonly id: string
		readonly expected_attempt: number
	}) => Effect.Effect<{
		readonly claimed: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	}>
	readonly settleMcpEventLease: (input: {
		readonly id: string
		readonly attempt: number
		readonly lease: TenantMcpEventLease | null
	}) => Effect.Effect<{
		readonly outcome: "noop" | "confirmed" | "uncertain" | "revoked_located"
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	}>
	readonly expireMcpEventLease: (input: {
		readonly id: string
		readonly attempt: number
	}) => Effect.Effect<{
		readonly outcome: "noop" | "uncertain" | "revoked_elapsed"
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	}>
	readonly revokeMcpEventSubscription: (id: string) => Effect.Effect<{
		readonly revoked: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	}>
	readonly claimMcpEventCleanup: (input: {
		readonly id: string
		readonly remote_id: string
	}) => Effect.Effect<{
		readonly claimed: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
	}>
	readonly settleMcpEventCleanup: (input: {
		readonly id: string
		readonly remote_id: string
		readonly removed: boolean
	}) => Effect.Effect<TenantMcpEventSubscriptionRecord | null>
	readonly expireMcpEventCleanup: (input: {
		readonly id: string
		readonly remote_id: string
	}) => Effect.Effect<TenantMcpEventSubscriptionRecord | null>
	readonly authorizeMcpEventDelivery: (input: {
		readonly subscription_id: string
		readonly vault_id: string
		readonly credential_id: string
		readonly credential_revision: string
		readonly remote_id: string
		readonly event: string
		readonly event_id: string
		readonly delivery_digest: string
	}) => Effect.Effect<TenantMcpEventAuthorizeResult>
	readonly eraseMcpEventSubscription: (id: string) => Effect.Effect<boolean>
	// ─── Resource directories ────────────────────────────────────────────────
	readonly registerFileDirectory: (fileId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupFileWorkspace: (fileId: string) => Effect.Effect<string | null>
	readonly deleteFileDirectory: (fileId: string) => Effect.Effect<void>
	readonly registerEnvironmentDirectory: (
		environmentId: string,
		workspaceId: string,
	) => Effect.Effect<void>
	readonly lookupEnvironmentWorkspace: (environmentId: string) => Effect.Effect<string | null>
	readonly deleteEnvironmentDirectory: (environmentId: string) => Effect.Effect<void>
	readonly registerAgentDirectory: (agentId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupAgentWorkspace: (agentId: string) => Effect.Effect<string | null>
	readonly deleteAgentDirectory: (agentId: string) => Effect.Effect<void>
	readonly registerArtifactDirectory: (
		artifactId: string,
		workspaceId: string,
	) => Effect.Effect<void>
	readonly lookupArtifactWorkspace: (artifactId: string) => Effect.Effect<string | null>
	readonly deleteArtifactDirectory: (artifactId: string) => Effect.Effect<void>
	readonly registerMemoryStoreDirectory: (
		storeId: string,
		workspaceId: string,
	) => Effect.Effect<void>
	readonly lookupMemoryStoreWorkspace: (storeId: string) => Effect.Effect<string | null>
	readonly deleteMemoryStoreDirectory: (storeId: string) => Effect.Effect<void>
	readonly registerSessionDirectory: (input: {
		readonly session_id: string
		readonly workspace_id: string
		readonly agent_id?: string
		readonly environment_id?: string
	}) => Effect.Effect<void>
	readonly lookupSessionDirectory: (sessionId: string) => Effect.Effect<{
		readonly workspace_id: string
		readonly agent_id: string
		readonly environment_id: string
	} | null>
	readonly deleteSessionDirectory: (sessionId: string) => Effect.Effect<void>
	// ─── Files ───────────────────────────────────────────────────────────────
	readonly getFile: (id: string) => Effect.Effect<TenantFileRecord | null>
	readonly reserveFile: (input: {
		readonly id: string
		readonly workspace_id: string
	}) => Effect.Effect<TenantFileReserveResult>
	readonly expireFileReservation: (id: string, reservation: number) => Effect.Effect<boolean>
	readonly createFile: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly reservation: number
		readonly filename: string
		readonly content_type: string
		readonly size: number
		readonly sha256: string
		readonly origin_session_id: string
		readonly origin_turn: number
		readonly origin_path: string
		readonly expires_in_seconds: number
		readonly internal: boolean
	}) => Effect.Effect<TenantFileCreateResult>
	readonly deleteFile: (id: string) => Effect.Effect<TenantFileRecord | null>
	readonly listFiles: (options: {
		readonly workspace_id: string
		readonly include_internal?: boolean
		readonly session_id?: string
		readonly filename_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}) => Effect.Effect<TenantFilePage>
	readonly listExpiredFiles: (limit?: number) => Effect.Effect<ReadonlyArray<TenantFileRecord>>
	// ─── Environments ────────────────────────────────────────────────────────
	readonly getEnvironmentV2: (id: string) => Effect.Effect<TenantEnvironmentRecord | null>
	readonly createEnvironmentV2: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly description: string | null
		readonly config_json: string
		readonly metadata_json: string
		readonly runner_key_digest?: string
		readonly runner_key_created_at?: number | null
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
	}) => Effect.Effect<TenantEnvironmentCreateResult>
	readonly updateEnvironmentV2: (input: {
		readonly id: string
		readonly expected_version: number | null
		readonly name?: string
		readonly description?: string | null
		readonly config_json?: string
		readonly config_type?: string
		readonly current_config_type?: string
		readonly metadata_json?: string
	}) => Effect.Effect<TenantEnvironmentMutationResult>
	readonly setEnvironmentRunnerKey: (input: {
		readonly id: string
		readonly digest: string
		readonly is_self_hosted: boolean
	}) => Effect.Effect<TenantEnvironmentMutationResult>
	readonly archiveEnvironmentV2: (input: {
		readonly id: string
		readonly expected_version?: number | null
	}) => Effect.Effect<TenantEnvironmentMutationResult>
	readonly deleteEnvironmentV2: (id: string) => Effect.Effect<TenantEnvironmentRecord | null>
	readonly listEnvironmentsV2: (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}) => Effect.Effect<TenantEnvironmentPage>
	// ─── Agents ──────────────────────────────────────────────────────────────
	readonly getAgentV2: (id: string) => Effect.Effect<TenantAgentRecord | null>
	readonly getAgentVersionV2: (
		agentId: string,
		version: number,
	) => Effect.Effect<TenantAgentVersionRecord | null>
	readonly createAgentV2: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly version_id: string
		readonly name: string
		readonly harness: string
		readonly replies_only: boolean
		readonly model_id: string
		readonly provider_credential_id: string
		readonly model_effort: string
		readonly has_system: boolean
		readonly system: string
		readonly has_description: boolean
		readonly description: string
		readonly mcp_servers: string
		readonly tools: string
		readonly skills: string
		readonly skill_history: string
		readonly subagents: string
		readonly metadata_json: string
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
	}) => Effect.Effect<TenantAgentCreateResult>
	readonly updateAgentV2: (input: {
		readonly id: string
		readonly expected_version: number
		readonly version_id: string
		readonly name: string
		readonly harness: string
		readonly replies_only: boolean
		readonly model_id: string
		readonly provider_credential_id: string
		readonly model_effort: string
		readonly has_system: boolean
		readonly system: string
		readonly has_description: boolean
		readonly description: string
		readonly mcp_servers: string
		readonly tools: string
		readonly skills: string
		readonly skill_history: string
		readonly subagents: string
		readonly metadata_json: string
	}) => Effect.Effect<TenantAgentMutationResult>
	readonly archiveAgentV2: (input: {
		readonly id: string
		readonly expected_version?: number | null
	}) => Effect.Effect<TenantAgentMutationResult>
	readonly listAgentsV2: (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}) => Effect.Effect<TenantAgentPage>
	readonly listAgentVersionsV2: (options: {
		readonly agent_id: string
		readonly order?: "asc" | "desc"
		readonly after_version?: number
		readonly limit?: number
	}) => Effect.Effect<TenantAgentVersionPage>
	// ─── Artifacts ───────────────────────────────────────────────────────────
	readonly getArtifactV2: (id: string) => Effect.Effect<TenantArtifactRecord | null>
	readonly getArtifactVersionV2: (
		artifactId: string,
		version: number,
	) => Effect.Effect<TenantArtifactVersionRecord | null>
	readonly reserveArtifactV2: (input: {
		readonly id: string
		readonly workspace_id: string
	}) => Effect.Effect<TenantArtifactReserveResult>
	readonly expireArtifactReservationV2: (id: string, reservation: number) => Effect.Effect<boolean>
	readonly createArtifactV2: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly reservation: number
		readonly name: string
		readonly manifest: string
		readonly capabilities: string
		readonly made_from: string
		readonly creation_request: string
		readonly file_count: number
		readonly total_bytes: number
	}) => Effect.Effect<TenantArtifactMutationResult>
	readonly addArtifactVersionV2: (input: {
		readonly id: string
		readonly expected_version: number
		readonly manifest: string
		readonly capabilities: string
		readonly made_from: string
		readonly version_request: string
		readonly file_count: number
		readonly total_bytes: number
	}) => Effect.Effect<TenantArtifactMutationResult>
	readonly publishArtifactV2: (input: {
		readonly id: string
		readonly token: string
		readonly pinned_version: number
		readonly access: TenantArtifactPublicAccess | "keep"
		readonly grant: string | "keep"
		readonly visibility: "public" | "workspace" | "keep"
		readonly condition:
			| { readonly type: "any" }
			| { readonly type: "unpublished" }
			| { readonly type: "published"; readonly token: string }
	}) => Effect.Effect<TenantArtifactMutationResult>
	readonly unpublishArtifactV2: (id: string) => Effect.Effect<TenantArtifactMutationResult>
	readonly deleteArtifactV2: (id: string) => Effect.Effect<TenantArtifactRecord | null>
	readonly listArtifactsV2: (options: {
		readonly workspace_id: string
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}) => Effect.Effect<TenantArtifactPage>
	readonly listArtifactVersionsV2: (options: {
		readonly artifact_id: string
		readonly order?: "asc" | "desc"
		readonly after_version?: number
		readonly limit?: number
	}) => Effect.Effect<TenantArtifactVersionPage>
	// ─── Memory Stores & Memories ────────────────────────────────────────────
	readonly getMemoryStoreV2: (id: string) => Effect.Effect<TenantMemoryStoreRecord | null>
	readonly createMemoryStoreV2: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly description: string
		readonly metadata_json: string
		readonly lineage_id?: string
		readonly idempotency_key_hash?: string
		readonly idempotency_fingerprint?: string
	}) => Effect.Effect<TenantMemoryStoreCreateResult>
	readonly updateMemoryStoreV2: (input: {
		readonly id: string
		readonly expected_configuration_version?: number
		readonly name?: string
		readonly description?: string
		readonly metadata_json?: string
	}) => Effect.Effect<TenantMemoryStoreMutationResult>
	readonly archiveMemoryStoreV2: (input: {
		readonly id: string
		readonly expected_configuration_version?: number
	}) => Effect.Effect<TenantMemoryStoreMutationResult>
	readonly deleteMemoryStoreV2: (id: string) => Effect.Effect<TenantMemoryStoreRecord | null>
	readonly listMemoryStoresV2: (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly created_from?: number
		readonly created_through?: number
		readonly order?: "asc" | "desc"
		readonly cursor?: string
		readonly limit?: number
	}) => Effect.Effect<TenantMemoryStorePage>
	readonly getMemoryV2: (
		storeId: string,
		memoryId: string,
	) => Effect.Effect<TenantMemoryRecord | null>
	readonly getMemoryByPathV2: (
		storeId: string,
		path: string,
	) => Effect.Effect<TenantMemoryRecord | null>
	readonly writeMemoryV2: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly memory_store_id: string
		readonly path: string
		readonly content: string
		readonly content_sha256: string
		readonly content_size_bytes: number
		readonly precondition: TenantMemoryWritePrecondition
		readonly max_memories: number
		readonly commit_id?: string | null
		readonly session_id?: string | null
	}) => Effect.Effect<TenantMemoryWriteResult>
	readonly deleteMemoryV2: (input: {
		readonly memory_store_id: string
		readonly path?: string
		readonly id?: string
		readonly expected_content_sha256?: string
	}) => Effect.Effect<TenantMemoryDeleteResult>
	readonly listMemoriesV2: (options: {
		readonly memory_store_id: string
		readonly prefix?: string
		readonly direct_children_only?: boolean
		readonly after_path?: string
		readonly limit?: number
	}) => Effect.Effect<TenantMemoryPage>
	readonly registerChannelDirectory: (channelId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupChannelWorkspace: (channelId: string) => Effect.Effect<string | null>
	readonly deleteChannelDirectory: (channelId: string) => Effect.Effect<void>
	readonly createChannel: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly channel_type: TenantChannelType
		readonly name: string
		readonly agent_id: string
		readonly session_key_template: string
		readonly mode: TenantChannelMode
		readonly signing_secret: string | null
		readonly allowed_senders_json: string
		readonly prompt_prefix: string | null
		readonly metadata_json: string
	}) => Effect.Effect<TenantChannelRecord>
	readonly getChannel: (
		id: string,
		workspaceId?: string,
	) => Effect.Effect<TenantChannelRecord | null>
	readonly listChannels: (options: {
		readonly workspace_id: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly after?: { readonly created_at: number; readonly id: string } | null
	}) => Effect.Effect<{
		readonly data: ReadonlyArray<TenantChannelRecord>
		readonly has_more: boolean
	}>
	readonly updateChannel: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly name?: string
		readonly agent_id?: string
		readonly session_key_template?: string
		readonly mode?: TenantChannelMode
		readonly signing_secret?: string | null
		readonly allowed_senders_json?: string
		readonly prompt_prefix?: string | null
		readonly status?: TenantChannelStatus
		readonly metadata_json?: string
	}) => Effect.Effect<TenantChannelRecord | null>
	readonly deleteChannel: (id: string, workspaceId: string) => Effect.Effect<boolean>
	readonly claimChannelDelivery: (input: {
		readonly channel_id: string
		readonly delivery_id: string
		readonly ttl_ms: number
	}) => Effect.Effect<{ readonly duplicate: boolean }>
	readonly getChannelSession: (
		workspaceId: string,
		sessionKey: string,
	) => Effect.Effect<string | null>
	readonly bindChannelSession: (input: {
		readonly workspace_id: string
		readonly session_key: string
		readonly session_id: string
	}) => Effect.Effect<void>
	readonly upsertWorkspaceInteraction: (input: UpsertTenantInteractionInput) => Effect.Effect<void>
	readonly listWorkspaceInteractions: (options: {
		readonly workspace_id: string
		readonly status?: TenantInteractionStatus
		readonly session_id?: string
		readonly limit?: number
	}) => Effect.Effect<ReadonlyArray<TenantInteractionRecord>>
	readonly listSessionIdsWithPendingInteractions: (
		workspaceId: string,
	) => Effect.Effect<ReadonlyArray<string>>
}

export class TenantDO extends Cloudflare.DurableObject<TenantDO, TenantObjectShape>()("TenantDO") {}

export const TenantDOLive = TenantDO.make(
	Effect.map(Cloudflare.DurableObjectState, (state) => {
		const { storage } = state.raw
		const sql = wrapDurableObjectSql(storage)
		let storeInstance: TenantStore | undefined
		let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined

		const store = () => (storeInstance ??= makeTenantStore(sql))
		const alarms = () =>
			(alarmsInstance ??= makeAlarmJobs(sql, {
				setAlarm: (at) => storage.setAlarm(at),
				deleteAlarm: () => storage.deleteAlarm(),
			}))

		const ensureAuditPruneScheduled = async (nowMs: number) => {
			store()
			const pending = alarms().list(20)
			if (!pending.some((job) => job.jobId === AUDIT_PRUNE_JOB_ID)) {
				await alarms().schedule({
					jobId: AUDIT_PRUNE_JOB_ID,
					kind: AUDIT_PRUNE_JOB_KIND,
					dueAt: nowMs + AUDIT_PRUNE_INTERVAL_MS,
				})
			}
		}

		const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
			Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				Effect.promise(async () => {
					const currentStore = store()
					const currentAlarms = alarms()
					await currentAlarms.runDue(nowMs, {
						[AUDIT_PRUNE_JOB_KIND]: async () => {
							currentStore.pruneAuditEvents(nowMs, AUDIT_RETENTION_MS)
							await currentAlarms.schedule({
								jobId: AUDIT_PRUNE_JOB_ID,
								kind: AUDIT_PRUNE_JOB_KIND,
								dueAt: nowMs + AUDIT_PRUNE_INTERVAL_MS,
							})
						},
						[WEBHOOK_EXPIRE_SECRET_JOB_KIND]: (job) => {
							const parsed = Option.getOrUndefined(decodeWebhookExpirePayload(job.payloadJson))
							if (parsed !== undefined) {
								currentStore.expirePreviousWebhookSecret(
									parsed.webhookId,
									parsed.forRevision,
									nowMs,
								)
							}
						},
					})
				}),
			)

		return Effect.succeed<TenantObjectShape & Cloudflare.DurableObjectShape>({
			alarm,
			ensureTenant: (tenantId, name) => Effect.sync(() => store().ensureTenant(tenantId, name)),
			ensureDefaultEnvironment: (tenantId) =>
				Effect.sync(() => store().ensureDefaultEnvironment(tenantId)),
			verifyApiKey: (rawKey) =>
				Effect.promise(async () => store().verifyApiKeyHash(await sha256Hex(rawKey))),
			createApiKey: (input) =>
				Effect.promise(async () => {
					const keyHash = await sha256Hex(input.rawKey)
					return store().createApiKey({
						id: input.id,
						prefix: input.prefix,
						keyHash,
						name: input.name,
						...(input.scopesJson === undefined ? {} : { scopesJson: input.scopesJson }),
						...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
					})
				}),
			revokeApiKey: (id) => Effect.sync(() => store().revokeApiKey(id)),
			putAgent: (input) => Effect.sync(() => store().putAgent(input)),
			getAgent: (id) => Effect.sync(() => store().getAgent(id)),
			listAgents: (options) => Effect.sync(() => store().listAgents(options)),
			putEnvironment: (input) => Effect.sync(() => store().putEnvironment(input)),
			getEnvironment: (id) => Effect.sync(() => store().getEnvironment(id)),
			createSessionIndex: (input) => Effect.sync(() => store().createSessionIndex(input)),
			getSessionIndex: (id) => Effect.sync(() => store().getSessionIndex(id)),
			findActiveSessionByReuseKey: (reuseKey) =>
				Effect.sync(() => store().findActiveSessionByReuseKey(reuseKey)),
			syncSessionStatus: (input) => Effect.sync(() => store().syncSessionStatus(input)),
			listSessionsIndex: (options) => Effect.sync(() => store().listSessionsIndex(options)),
			putBudget: (input) => Effect.sync(() => store().putBudget(input)),
			isBlockedByBudget: (input) => Effect.sync(() => store().isBlockedByBudget(input)),
			settleUsageBatch: (items) => Effect.sync(() => store().settleUsageBatch(items)),
			appendAuditEvent: (input) =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const event = store().appendAuditEvent(input)
						await ensureAuditPruneScheduled(nowMs)
						return event
					}),
				),
			listAuditEvents: (options) => Effect.sync(() => store().listAuditEvents(options)),
			recordListingRows: (rows, memoryMounts) =>
				Effect.sync(() => store().recordListingRows(rows, memoryMounts)),
			pageListingRows: (filter, after, limit) =>
				Effect.sync(() => store().pageListingRows(filter, after, limit)),
			getListingRow: (kind, id, workspaceId) =>
				Effect.sync(() => store().getListingRow(kind, id, workspaceId)),
			insertAuditChainRow: (row) => Effect.sync(() => store().insertAuditChainRow(row)),
			listAuditChainRows: (workspaceId, options) =>
				Effect.sync(() => store().listAuditChainRows(workspaceId, options)),
			listAuditChainRowsChronological: (workspaceId, action) =>
				Effect.sync(() => store().listAuditChainRowsChronological(workspaceId, action)),
			deleteAuditChainRowsByWorkspace: (workspaceId) =>
				Effect.sync(() => store().deleteAuditChainRowsByWorkspace(workspaceId)),
			recordUsageLedgerRow: (entry) => Effect.sync(() => store().recordUsageLedgerRow(entry)),
			listUsageLedgerRows: (filter, options) =>
				Effect.sync(() => store().listUsageLedgerRows(filter, options)),
			listUsageLedgerRowsChronological: (filter) =>
				Effect.sync(() => store().listUsageLedgerRowsChronological(filter)),
			deleteUsageLedgerRowsBySession: (workspaceId, sessionId) =>
				Effect.sync(() => store().deleteUsageLedgerRowsBySession(workspaceId, sessionId)),
			deleteUsageLedgerRowsByWorkspace: (workspaceId) =>
				Effect.sync(() => store().deleteUsageLedgerRowsByWorkspace(workspaceId)),

			// Control Plane
			getWorkspace: (id) => Effect.sync(() => store().getWorkspace(id)),
			ensureDefaultWorkspace: () =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().ensureDefaultWorkspace(nowMs)),
			createWorkspace: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createWorkspace({ ...input, now_ms: nowMs }),
				),
			updateWorkspace: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateWorkspace({ ...input, now_ms: nowMs }),
				),
			archiveWorkspace: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().archiveWorkspace(id, nowMs)),
			restoreWorkspace: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().restoreWorkspace(id, nowMs)),
			beginWorkspaceErasure: (id, allowDefault) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().beginWorkspaceErasure(id, allowDefault, nowMs),
				),
			completeWorkspaceErasure: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().completeWorkspaceErasure(id, nowMs)),
			listWorkspaces: (options) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().listWorkspaces({ ...options, now_ms: nowMs }),
				),

			createNamedApiKey: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createNamedApiKey({ ...input, now_ms: nowMs }),
				),
			getNamedApiKey: (id) => Effect.sync(() => store().getNamedApiKey(id)),
			getNamedApiKeyByHash: (secretHash) =>
				Effect.sync(() => store().getNamedApiKeyByHash(secretHash)),
			archiveNamedApiKey: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().archiveNamedApiKey(id, nowMs)),
			listNamedApiKeys: (options) => Effect.sync(() => store().listNamedApiKeys(options)),

			getAuditChainHead: (workspaceId) => Effect.sync(() => store().getAuditChainHead(workspaceId)),
			appendAuditChainRecord: (input) => Effect.sync(() => store().appendAuditChainRecord(input)),

			getWorkspaceBudget: (id) => Effect.sync(() => store().getWorkspaceBudget(id)),
			createWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createWorkspaceBudget({ ...input, now_ms: nowMs }),
				),
			updateWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateWorkspaceBudget({ ...input, now_ms: nowMs }),
				),
			pauseWorkspaceBudget: (id, workspaceId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().pauseWorkspaceBudget(id, workspaceId, nowMs),
				),
			resumeWorkspaceBudget: (id, workspaceId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().resumeWorkspaceBudget(id, workspaceId, nowMs),
				),
			archiveWorkspaceBudget: (id, workspaceId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().archiveWorkspaceBudget(id, workspaceId, nowMs),
				),
			listWorkspaceBudgets: (options) => Effect.sync(() => store().listWorkspaceBudgets(options)),
			getMatchingActiveBudgetIds: (input) =>
				Effect.sync(() => store().getMatchingActiveBudgetIds(input)),
			recordWorkspaceBudgetSpend: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().recordWorkspaceBudgetSpend({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),
			isBlockedByWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().isBlockedByWorkspaceBudget({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),
			isRunawayOverWorkspaceBudget: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().isRunawayOverWorkspaceBudget({
						...input,
						now_ms: input.now_ms ?? nowMs,
					}),
				),

			getErasureJob: (id) => Effect.sync(() => store().getErasureJob(id)),
			openErasureJob: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().openErasureJob({ ...input, now_ms: nowMs }),
				),
			advanceErasureJobStage: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().advanceErasureJobStage({ ...input, now_ms: nowMs }),
				),
			markErasureJobBlocked: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().markErasureJobBlocked({ ...input, now_ms: nowMs }),
				),
			retryErasureJob: (id, workspaceId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().retryErasureJob(id, workspaceId, nowMs),
				),
			completeErasureJob: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().completeErasureJob({ ...input, now_ms: nowMs }),
				),
			listErasureJobs: (options) => Effect.sync(() => store().listErasureJobs(options)),

			registerWebhookDirectory: (webhookId, workspaceId) =>
				Effect.sync(() => store().registerWebhookDirectory(webhookId, workspaceId)),
			lookupWebhookWorkspace: (webhookId) =>
				Effect.sync(() => store().lookupWebhookWorkspace(webhookId)),
			getWebhookEndpoint: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().getWebhookEndpoint(id, nowMs)),
			createWebhookEndpoint: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
				),
			updateWebhookEndpoint: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
				),
			pauseWebhookEndpoint: (id, workspaceId, nowMs) =>
				Effect.map(Clock.currentTimeMillis, (clockNow) =>
					store().pauseWebhookEndpoint(id, workspaceId, nowMs ?? clockNow),
				),
			resumeWebhookEndpoint: (id, workspaceId, nowMs) =>
				Effect.map(Clock.currentTimeMillis, (clockNow) =>
					store().resumeWebhookEndpoint(id, workspaceId, nowMs ?? clockNow),
				),
			rotateWebhookSecret: (input) =>
				Effect.promise(async () => {
					const result = store().rotateWebhookSecret(input)
					if (result.ok) {
						await alarms().schedule({
							jobId: webhookExpireSecretJobId(input.id),
							kind: WEBHOOK_EXPIRE_SECRET_JOB_KIND,
							dueAt: result.rotated_previous_expires_at,
							payload: {
								webhookId: input.id,
								forRevision: result.rotated_revision,
							},
						})
					}
					return result
				}),
			expirePreviousWebhookSecret: (id, forRevision) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().expirePreviousWebhookSecret(id, forRevision, nowMs),
				),
			recordWebhookOutcome: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().recordWebhookOutcome({ ...input, now_ms: nowMs }),
				),
			deleteWebhookEndpoint: (id, workspaceId) =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const result = store().deleteWebhookEndpoint(id, workspaceId, nowMs)
						if (result.ok) {
							await alarms().cancel(webhookExpireSecretJobId(id))
						}
						return result
					}),
				),
			listWebhookEndpoints: (options) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().listWebhookEndpoints({ ...options, now_ms: nowMs }),
				),
			getWebhookSubscriptionAt: (webhookId, occurredAt) =>
				Effect.sync(() => store().getWebhookSubscriptionAt(webhookId, occurredAt)),
			listWebhookSubscriptionHistory: (webhookId) =>
				Effect.sync(() => store().listWebhookSubscriptionHistory(webhookId)),

			registerVaultDirectory: (vaultId, workspaceId) =>
				Effect.sync(() => store().registerVaultDirectory(vaultId, workspaceId)),
			lookupVaultWorkspace: (vaultId) => Effect.sync(() => store().lookupVaultWorkspace(vaultId)),
			registerMcpEventSubscriptionDirectory: (subscriptionId, workspaceId) =>
				Effect.sync(() =>
					store().registerMcpEventSubscriptionDirectory(subscriptionId, workspaceId),
				),
			lookupMcpEventSubscriptionWorkspace: (subscriptionId) =>
				Effect.sync(() => store().lookupMcpEventSubscriptionWorkspace(subscriptionId)),
			deleteMcpEventSubscriptionDirectory: (subscriptionId) =>
				Effect.sync(() => store().deleteMcpEventSubscriptionDirectory(subscriptionId)),
			getVault: (id) => Effect.sync(() => store().getVault(id)),
			createVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createVault({ ...input, now_ms: nowMs }),
				),
			updateVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateVault({ ...input, now_ms: nowMs }),
				),
			archiveVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().archiveVault({ ...input, now_ms: nowMs }),
				),
			deleteVault: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().deleteVault({ ...input, now_ms: nowMs }),
				),
			confirmVaultSealed: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().confirmVaultSealed(id, nowMs)),
			listVaults: (options) => Effect.sync(() => store().listVaults(options)),
			listPendingVaultSeals: () => Effect.sync(() => store().listPendingVaultSeals()),
			getCredential: (id) => Effect.sync(() => store().getCredential(id)),
			getActiveCredentialByUrlClaim: (urlClaim) =>
				Effect.sync(() => store().getActiveCredentialByUrlClaim(urlClaim)),
			listActiveCredentialsInVault: (vaultId) =>
				Effect.sync(() => store().listActiveCredentialsInVault(vaultId)),
			createCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createCredential({ ...input, now_ms: nowMs }),
				),
			confirmCredentialStored: (input) => Effect.sync(() => store().confirmCredentialStored(input)),
			rotateCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().rotateCredential({ ...input, now_ms: nowMs }),
				),
			updateCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateCredential({ ...input, now_ms: nowMs }),
				),
			archiveCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().archiveCredential({ ...input, now_ms: nowMs }),
				),
			deleteCredential: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().deleteCredential({ ...input, now_ms: nowMs }),
				),
			confirmCredentialErased: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().confirmCredentialErased({ ...input, now_ms: nowMs }),
				),
			listCredentials: (options) => Effect.sync(() => store().listCredentials(options)),
			listPendingCredentialErasures: () =>
				Effect.sync(() => store().listPendingCredentialErasures()),
			getMcpEventSubscription: (id) => Effect.sync(() => store().getMcpEventSubscription(id)),
			configureMcpEventSubscription: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().configureMcpEventSubscription({ ...input, now_ms: nowMs }),
				),
			listMcpEventSubscriptions: (options) =>
				Effect.sync(() => store().listMcpEventSubscriptions(options)),
			claimMcpEventLease: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().claimMcpEventLease({ ...input, now_ms: nowMs }),
				),
			settleMcpEventLease: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().settleMcpEventLease({ ...input, now_ms: nowMs }),
				),
			expireMcpEventLease: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().expireMcpEventLease({ ...input, now_ms: nowMs }),
				),
			revokeMcpEventSubscription: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().revokeMcpEventSubscription({ id, now_ms: nowMs }),
				),
			claimMcpEventCleanup: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().claimMcpEventCleanup({ ...input, now_ms: nowMs }),
				),
			settleMcpEventCleanup: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().settleMcpEventCleanup({ ...input, now_ms: nowMs }),
				),
			expireMcpEventCleanup: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().expireMcpEventCleanup({ ...input, now_ms: nowMs }),
				),
			authorizeMcpEventDelivery: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().authorizeMcpEventDelivery({ ...input, now_ms: nowMs }),
				),
			eraseMcpEventSubscription: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().eraseMcpEventSubscription(id, nowMs),
				),
			registerFileDirectory: (fileId, workspaceId) =>
				Effect.sync(() => store().registerFileDirectory(fileId, workspaceId)),
			lookupFileWorkspace: (fileId) => Effect.sync(() => store().lookupFileWorkspace(fileId)),
			deleteFileDirectory: (fileId) => Effect.sync(() => store().deleteFileDirectory(fileId)),
			registerEnvironmentDirectory: (environmentId, workspaceId) =>
				Effect.sync(() => store().registerEnvironmentDirectory(environmentId, workspaceId)),
			lookupEnvironmentWorkspace: (environmentId) =>
				Effect.sync(() => store().lookupEnvironmentWorkspace(environmentId)),
			deleteEnvironmentDirectory: (environmentId) =>
				Effect.sync(() => store().deleteEnvironmentDirectory(environmentId)),
			registerAgentDirectory: (agentId, workspaceId) =>
				Effect.sync(() => store().registerAgentDirectory(agentId, workspaceId)),
			lookupAgentWorkspace: (agentId) => Effect.sync(() => store().lookupAgentWorkspace(agentId)),
			deleteAgentDirectory: (agentId) => Effect.sync(() => store().deleteAgentDirectory(agentId)),
			registerArtifactDirectory: (artifactId, workspaceId) =>
				Effect.sync(() => store().registerArtifactDirectory(artifactId, workspaceId)),
			lookupArtifactWorkspace: (artifactId) =>
				Effect.sync(() => store().lookupArtifactWorkspace(artifactId)),
			deleteArtifactDirectory: (artifactId) =>
				Effect.sync(() => store().deleteArtifactDirectory(artifactId)),
			registerMemoryStoreDirectory: (storeId, workspaceId) =>
				Effect.sync(() => store().registerMemoryStoreDirectory(storeId, workspaceId)),
			lookupMemoryStoreWorkspace: (storeId) =>
				Effect.sync(() => store().lookupMemoryStoreWorkspace(storeId)),
			deleteMemoryStoreDirectory: (storeId) =>
				Effect.sync(() => store().deleteMemoryStoreDirectory(storeId)),
			registerSessionDirectory: (input) =>
				Effect.sync(() => store().registerSessionDirectory(input)),
			lookupSessionDirectory: (sessionId) =>
				Effect.sync(() => store().lookupSessionDirectory(sessionId)),
			deleteSessionDirectory: (sessionId) =>
				Effect.sync(() => store().deleteSessionDirectory(sessionId)),
			getFile: (id) => Effect.sync(() => store().getFile(id)),
			reserveFile: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().reserveFile({ ...input, now_ms: nowMs }),
				),
			expireFileReservation: (id, reservation) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().expireFileReservation(id, reservation, nowMs),
				),
			createFile: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createFile({ ...input, now_ms: nowMs }),
				),
			deleteFile: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().deleteFile(id, nowMs)),
			listFiles: (options) => Effect.sync(() => store().listFiles(options)),
			listExpiredFiles: (limit) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().listExpiredFiles(nowMs, limit)),
			getEnvironmentV2: (id) => Effect.sync(() => store().getEnvironmentV2(id)),
			createEnvironmentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createEnvironmentV2({ ...input, now_ms: nowMs }),
				),
			updateEnvironmentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateEnvironmentV2({ ...input, now_ms: nowMs }),
				),
			setEnvironmentRunnerKey: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().setEnvironmentRunnerKey({ ...input, now_ms: nowMs }),
				),
			archiveEnvironmentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().archiveEnvironmentV2({ ...input, now_ms: nowMs }),
				),
			deleteEnvironmentV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().deleteEnvironmentV2(id, nowMs)),
			listEnvironmentsV2: (options) => Effect.sync(() => store().listEnvironmentsV2(options)),
			getAgentV2: (id) => Effect.sync(() => store().getAgentV2(id)),
			getAgentVersionV2: (agentId, version) =>
				Effect.sync(() => store().getAgentVersionV2(agentId, version)),
			createAgentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createAgentV2({ ...input, now_ms: nowMs }),
				),
			updateAgentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateAgentV2({ ...input, now_ms: nowMs }),
				),
			archiveAgentV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().archiveAgentV2({ ...input, now_ms: nowMs }),
				),
			listAgentsV2: (options) => Effect.sync(() => store().listAgentsV2(options)),
			listAgentVersionsV2: (options) => Effect.sync(() => store().listAgentVersionsV2(options)),
			getArtifactV2: (id) => Effect.sync(() => store().getArtifactV2(id)),
			getArtifactVersionV2: (artifactId, version) =>
				Effect.sync(() => store().getArtifactVersionV2(artifactId, version)),
			reserveArtifactV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().reserveArtifactV2({ ...input, now_ms: nowMs }),
				),
			expireArtifactReservationV2: (id, reservation) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().expireArtifactReservationV2(id, reservation, nowMs),
				),
			createArtifactV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createArtifactV2({ ...input, now_ms: nowMs }),
				),
			addArtifactVersionV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().addArtifactVersionV2({ ...input, now_ms: nowMs }),
				),
			publishArtifactV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().publishArtifactV2({ ...input, now_ms: nowMs }),
				),
			unpublishArtifactV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().unpublishArtifactV2(id, nowMs)),
			deleteArtifactV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().deleteArtifactV2(id, nowMs)),
			listArtifactsV2: (options) => Effect.sync(() => store().listArtifactsV2(options)),
			listArtifactVersionsV2: (options) =>
				Effect.sync(() => store().listArtifactVersionsV2(options)),
			getMemoryStoreV2: (id) => Effect.sync(() => store().getMemoryStoreV2(id)),
			createMemoryStoreV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createMemoryStoreV2({ ...input, now_ms: nowMs }),
				),
			updateMemoryStoreV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateMemoryStoreV2({ ...input, now_ms: nowMs }),
				),
			archiveMemoryStoreV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().archiveMemoryStoreV2({ ...input, now_ms: nowMs }),
				),
			deleteMemoryStoreV2: (id) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => store().deleteMemoryStoreV2(id, nowMs)),
			listMemoryStoresV2: (options) => Effect.sync(() => store().listMemoryStoresV2(options)),
			getMemoryV2: (storeId, memoryId) => Effect.sync(() => store().getMemoryV2(storeId, memoryId)),
			getMemoryByPathV2: (storeId, path) =>
				Effect.sync(() => store().getMemoryByPathV2(storeId, path)),
			writeMemoryV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().writeMemoryV2({ ...input, now_ms: nowMs }),
				),
			deleteMemoryV2: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().deleteMemoryV2({ ...input, now_ms: nowMs }),
				),
			listMemoriesV2: (options) => Effect.sync(() => store().listMemoriesV2(options)),
			registerChannelDirectory: (channelId, workspaceId) =>
				Effect.sync(() => store().registerChannelDirectory(channelId, workspaceId)),
			lookupChannelWorkspace: (channelId) =>
				Effect.sync(() => store().lookupChannelWorkspace(channelId)),
			deleteChannelDirectory: (channelId) =>
				Effect.sync(() => store().deleteChannelDirectory(channelId)),
			createChannel: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().createChannel({ ...input, now_ms: nowMs }),
				),
			getChannel: (id, workspaceId) => Effect.sync(() => store().getChannel(id, workspaceId)),
			listChannels: (options) => Effect.sync(() => store().listChannels(options)),
			updateChannel: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().updateChannel({ ...input, now_ms: nowMs }),
				),
			deleteChannel: (id, workspaceId) => Effect.sync(() => store().deleteChannel(id, workspaceId)),
			claimChannelDelivery: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().claimChannelDelivery({ ...input, now_ms: nowMs }),
				),
			getChannelSession: (workspaceId, sessionKey) =>
				Effect.sync(() => store().getChannelSession(workspaceId, sessionKey)),
			bindChannelSession: (input) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().bindChannelSession({ ...input, now_ms: nowMs }),
				),
			upsertWorkspaceInteraction: (input) =>
				Effect.sync(() => store().upsertWorkspaceInteraction(input)),
			listWorkspaceInteractions: (options) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().listWorkspaceInteractions({ ...options, now_ms: nowMs }),
				),
			listSessionIdsWithPendingInteractions: (workspaceId) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) =>
					store().listSessionIdsWithPendingInteractions(workspaceId, nowMs),
				),
		})
	}),
)
