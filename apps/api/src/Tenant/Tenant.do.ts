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
	TenantAuditChainAppendInput,
	TenantAuditChainAppendResult,
	TenantAuditChainHeadRecord,
	TenantAuditChainRow,
	TenantBudgetMutationResult,
	TenantCredentialCreateResult,
	TenantCredentialMutationResult,
	TenantCredentialPage,
	TenantCredentialRecord,
	TenantErasureJobPage,
	TenantErasureJobRecord,
	TenantErasureMutationResult,
	TenantErasureScopeKind,
	TenantErasureStage,
	TenantListingEntry,
	TenantListingFilter,
	TenantListingMemoryMount,
	TenantListingUpsertRow,
	TenantMcpEventAuthorizeResult,
	TenantMcpEventConfiguration,
	TenantMcpEventLease,
	TenantMcpEventSubscriptionRecord,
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
		})
	}),
)
