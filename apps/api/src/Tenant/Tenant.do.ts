import { tenantCalls } from "./TenantCalls.ts"
import { previousReleaseCalls } from "./PreviousRelease.ts"
import * as Context from "effect/Context"
import { MetricWriter } from "../MetricWriter.ts"
import { observeDatabase } from "../Sqlite/DatabasePressure.ts"
import type { ExperimentChange } from "./TenantExperiments.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { WorkspaceRequestsPerMinute } from "@checkfu/sdk/Limits"
import type { WorkspaceModel } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { makeObjectAlarms } from "../Sqlite/ObjectAlarms.ts"
import type {
	TenantRunIndexFilter,
	TenantRunIndexGroup,
	TenantRunIndexGroupBy,
	TenantRunIndexPage,
	TenantRunIndexRecord,
} from "./TenantRunIndex.ts"
import type {
	FailureIssueStatus,
	FailureIssueUpdate,
	TenantFailureIssue,
	TenantFailureIssueFilter,
	TenantFailureIssuePage,
} from "./TenantFailureIssues.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { instrumentDurableObjectSql, readTurnTelemetryReporter } from "../Sqlite/TurnTelemetry.ts"
import {
	TENANT_WEBHOOK_EXPIRE_SECRET_JOB_KIND,
	armTenantRetentionAlarm,
	armTenantStorageCount,
	makeTenantStore,
	runTenantAlarmJobs,
} from "./TenantStore.ts"
import type { TenantEvalStore } from "./TenantEvalStore.ts"
import type {
	AuditFilter,
	ApiKeyRecord,
	TenantAgentCreateResult,
	TenantAgentMutationResult,
	TenantAgentPage,
	TenantAgentRecord,
	TenantAgentVersionPage,
	TenantAgentVersionRecord,
	TenantArtifactMutationResult,
	TenantArtifactPage,
	TenantArtifactRecord,
	TenantArtifactReserveResult,
	TenantArtifactVersionPage,
	TenantArtifactVersionRecord,
	TenantAuditChainAppendInput,
	TenantAuditChainAppendResult,
	TenantAuditChainChronologicalOptions,
	TenantAuditChainChronologicalPage,
	TenantAuditChainHeadRecord,
	TenantAuditChainRow,
	AutomationMemoryStoreRef,
	TenantArtifactDeletion,
	TenantConditionalArtifactDeletion,
	TenantSkillUser,
	TenantAutomationResourceClaimResult,
	TenantBudgetCreateResult,
	TenantBudgetUpdateResult,
	TenantBudgetMutationResult,
	ConnectMatch,
	CredentialCatalogSource,
	TenantCredentialCreateResult,
	TenantCredentialMutationResult,
	TenantCredentialPage,
	TenantCredentialRecord,
	TenantEnvironmentCreateResult,
	TenantEnvironmentDeletion,
	TenantEnvironmentMutationResult,
	TenantEnvironmentPage,
	TenantEnvironmentRecord,
	TenantFileCreateResult,
	TenantFilePage,
	ByteKind,
	TenantFileRecord,
	TenantFileReserveResult,
	TenantListingEntry,
	TenantListingFilter,
	TenantListingSessionLink,
	TenantListingUpsertRow,
	TenantMcpEventAuthorizeResult,
	TenantMcpEventConfiguration,
	TenantMcpEventLease,
	TenantMcpEventSubscriptionRecord,
	TenantMemoryDeleteResult,
	TenantMemoryIndexPage,
	TenantMemoryRecord,
	TenantMemoryStoreCreateResult,
	TenantMemoryStoreArchival,
	TenantMemoryStoreMutationResult,
	TenantMemoryStorePage,
	TenantMemoryStoreRecord,
	TenantConsolidationMark,
	TenantConsolidationSource,
	TenantMemoryWriteInput,
	TenantMemoryWritePrecondition,
	TenantMemoryWriteResult,
	TenantNamedApiKeyPage,
	TenantNamedApiKeyRecord,
	TenantBudgetAlert,
	TenantSettleWorkspaceBudgetsInput,
	TenantSettleWorkspaceBudgetsResult,
	TenantStore,
	TenantTurnContextInput,
	TenantTurnContextResult,
	TenantUsageLedgerFilter,
	TenantTimeUsageRow,
	TenantUsageLedgerRow,
	TenantUsageListOptions,
	TenantUsageListResult,
	TenantUsageSeriesGranularity,
	TenantUsageSeriesResult,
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
	TenantAdmissionPlace,
	TenantBudgetStop,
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
	WorkspaceBudgetAdmission,
} from "./TenantStore.ts"
import { withObjectLogs } from "../ObjectLogs.ts"
import { TenantDO } from "./TenantWorkerDef.ts"

const webhookExpireSecretJobId = (webhookId: string): string =>
	`tenant:webhook-expire-secret:${webhookId}`

/**
 * RPC surface exposed by a per-tenant `TenantDO` Durable Object. `tools/release/CheckObjectCalls.ts`
 * reads it as text to compare releases, so it is written out and not derived from the store.
 */
export type TenantObjectShape = {
	readonly verifyApiKey: (rawKey: string) => Effect.Effect<ApiKeyRecord | null>
	/** Refuses every token of the session issued before `notBefore` (seconds); answers the cutoff now kept. */
	readonly cutSessionTokens: (sessionId: string, notBefore: number) => Effect.Effect<number>
	/** The issue time, in seconds, a session's tokens need; null when none was ever cut. */
	readonly sessionTokensNotBefore: (sessionId: string) => Effect.Effect<number | null>
	readonly createApiKey: (input: {
		readonly id: string
		readonly prefix: string
		readonly rawKey: string
		readonly name: string
		readonly scopesJson?: string
		readonly expiresAt?: number | null
	}) => Effect.Effect<ApiKeyRecord>
	readonly revokeApiKey: (id: string) => Effect.Effect<boolean>
	readonly editingPlatform: (
		...args: Parameters<TenantStore["editingPlatform"]>
	) => Effect.Effect<ReturnType<TenantStore["editingPlatform"]>>
	readonly indexPlatform: (
		...args: Parameters<TenantStore["indexPlatform"]>
	) => Effect.Effect<ReturnType<TenantStore["indexPlatform"]>>
	readonly platformPage: (
		...args: Parameters<TenantStore["platformPage"]>
	) => Effect.Effect<ReturnType<TenantStore["platformPage"]>>
	readonly recordListingRows: (
		rows: ReadonlyArray<TenantListingUpsertRow>,
		links: ReadonlyArray<TenantListingSessionLink>,
		allMemoryStores?: boolean,
	) => Effect.Effect<boolean>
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
	readonly getListingAgentId: (id: string, workspaceId: string) => Effect.Effect<string | null>
	readonly insertAuditChainRow: (row: TenantAuditChainRow) => Effect.Effect<void>
	readonly listAuditChainRows: (
		workspaceId: string,
		options?: AuditFilter & { readonly limit?: number; readonly page?: number },
	) => Effect.Effect<{
		readonly records: ReadonlyArray<TenantAuditChainRow>
		readonly next_page: string | null
	}>
	readonly listAuditChainRowsChronological: (
		workspaceId: string,
		options?: TenantAuditChainChronologicalOptions,
	) => Effect.Effect<TenantAuditChainChronologicalPage>
	/** Writes a model request's usage row and debits the budgets it falls under; a repeat changes nothing. */
	/** Writes the usage row, debits the budgets once per request, and returns the alerts it raised. */
	readonly recordUsageSettlement: (
		entry: TenantUsageLedgerRow,
	) => Effect.Effect<ReadonlyArray<TenantBudgetAlert>>
	readonly recordTimeUsage: (
		entry: TenantTimeUsageRow,
	) => Effect.Effect<ReadonlyArray<TenantBudgetAlert>>
	/** Keeps a settled run in the workspace's run index, replacing an older copy of it. */
	readonly recordRunIndex: (row: TenantRunIndexRecord) => Effect.Effect<void>
	/** Gives a run's Idempotency-Key to its first request; a repeat reads back that request's attempt. */
	readonly claimRun: (
		input: Parameters<TenantStore["claimRun"]>[0],
	) => Effect.Effect<ReturnType<TenantStore["claimRun"]>>
	readonly keyedRun: (keyHash: string) => Effect.Effect<ReturnType<TenantStore["keyedRun"]>>
	/** Keeps the first answer of a run's Idempotency-Key and returns the one kept. */
	readonly keepRunAnswer: (
		input: Parameters<TenantStore["keepRunAnswer"]>[0],
	) => Effect.Effect<ReturnType<TenantStore["keepRunAnswer"]>>
	/** Frees the Idempotency-Key of a run that was refused. */
	readonly releaseRun: (input: Parameters<TenantStore["releaseRun"]>[0]) => Effect.Effect<void>
	readonly createExporter: (
		...args: Parameters<TenantStore["createExporter"]>
	) => Effect.Effect<ReturnType<TenantStore["createExporter"]>>
	readonly listExporters: (
		...args: Parameters<TenantStore["listExporters"]>
	) => Effect.Effect<ReturnType<TenantStore["listExporters"]>>
	readonly resealExporter: (
		...args: Parameters<TenantStore["resealExporter"]>
	) => Effect.Effect<ReturnType<TenantStore["resealExporter"]>>
	readonly deleteExporter: (
		...args: Parameters<TenantStore["deleteExporter"]>
	) => Effect.Effect<ReturnType<TenantStore["deleteExporter"]>>
	readonly recordExport: (
		...args: Parameters<TenantStore["recordExport"]>
	) => Effect.Effect<ReturnType<TenantStore["recordExport"]>>
	readonly membership: (
		...args: Parameters<TenantStore["membership"]>
	) => Effect.Effect<ReturnType<TenantStore["membership"]>>
	readonly changeMembership: (
		...args: Parameters<TenantStore["changeMembership"]>
	) => Effect.Effect<ReturnType<TenantStore["changeMembership"]>>
	readonly activeMember: (
		...args: Parameters<TenantStore["activeMember"]>
	) => Effect.Effect<ReturnType<TenantStore["activeMember"]>>
	readonly openDashboard: (
		...args: Parameters<TenantStore["openDashboard"]>
	) => Effect.Effect<ReturnType<TenantStore["openDashboard"]>>
	readonly getDashboard: (
		...args: Parameters<TenantStore["getDashboard"]>
	) => Effect.Effect<ReturnType<TenantStore["getDashboard"]>>
	readonly listDashboards: (
		...args: Parameters<TenantStore["listDashboards"]>
	) => Effect.Effect<ReturnType<TenantStore["listDashboards"]>>
	readonly revokeDashboard: (
		...args: Parameters<TenantStore["revokeDashboard"]>
	) => Effect.Effect<ReturnType<TenantStore["revokeDashboard"]>>
	readonly createInvite: (
		...args: Parameters<TenantStore["createInvite"]>
	) => Effect.Effect<ReturnType<TenantStore["createInvite"]>>
	readonly listInvites: (
		...args: Parameters<TenantStore["listInvites"]>
	) => Effect.Effect<ReturnType<TenantStore["listInvites"]>>
	readonly revokeInvite: (
		...args: Parameters<TenantStore["revokeInvite"]>
	) => Effect.Effect<ReturnType<TenantStore["revokeInvite"]>>
	readonly acceptInvite: (
		...args: Parameters<TenantStore["acceptInvite"]>
	) => Effect.Effect<ReturnType<TenantStore["acceptInvite"]>>
	readonly planExperiment: (
		...args: Parameters<TenantStore["planExperiment"]>
	) => Effect.Effect<ReturnType<TenantStore["planExperiment"]>>
	readonly getExperiment: (
		...args: Parameters<TenantStore["getExperiment"]>
	) => Effect.Effect<ReturnType<TenantStore["getExperiment"]>>
	readonly finishExperiment: (
		...args: Parameters<TenantStore["finishExperiment"]>
	) => Effect.Effect<ReturnType<TenantStore["finishExperiment"]>>
	readonly recordExperimentSession: (
		...args: Parameters<TenantStore["recordExperimentSession"]>
	) => Effect.Effect<ReturnType<TenantStore["recordExperimentSession"]>>
	readonly experimentGoals: (
		...args: Parameters<TenantStore["experimentGoals"]>
	) => Effect.Effect<ReturnType<TenantStore["experimentGoals"]>>
	readonly agentProfiles: (
		...args: Parameters<TenantStore["agentProfiles"]>
	) => Effect.Effect<ReturnType<TenantStore["agentProfiles"]>>
	readonly saveAgentProfile: (
		...args: Parameters<TenantStore["saveAgentProfile"]>
	) => Effect.Effect<ReturnType<TenantStore["saveAgentProfile"]>>
	readonly oauthGrant: (
		...args: Parameters<TenantStore["oauthGrant"]>
	) => Effect.Effect<ReturnType<TenantStore["oauthGrant"]>>
	readonly createGoal: (
		...args: Parameters<TenantStore["createGoal"]>
	) => Effect.Effect<ReturnType<TenantStore["createGoal"]>>
	readonly listGoals: (
		...args: Parameters<TenantStore["listGoals"]>
	) => Effect.Effect<ReturnType<TenantStore["listGoals"]>>
	readonly deleteGoal: (
		...args: Parameters<TenantStore["deleteGoal"]>
	) => Effect.Effect<ReturnType<TenantStore["deleteGoal"]>>
	readonly goalRate: (
		...args: Parameters<TenantStore["goalRate"]>
	) => Effect.Effect<ReturnType<TenantStore["goalRate"]>>
	/** Set or revoke the workspace history grant for one reader. */
	readonly writeHistoryStore: (
		...args: Parameters<TenantStore["writeHistoryStore"]>
	) => Effect.Effect<ReturnType<TenantStore["writeHistoryStore"]>>
	/** Access the workspace history grant for one reader. */
	readonly getHistoryStore: (
		...args: Parameters<TenantStore["getHistoryStore"]>
	) => Effect.Effect<ReturnType<TenantStore["getHistoryStore"]>>
	readonly listPeople: (
		...args: Parameters<TenantStore["listPeople"]>
	) => Effect.Effect<ReturnType<TenantStore["listPeople"]>>
	/** The runs that pass the filter, newest first by default. */
	readonly listRunIndex: (
		...args: Parameters<TenantStore["listRunIndex"]>
	) => Effect.Effect<TenantRunIndexPage>
	/** The runs that pass the filter, grouped. */
	readonly groupRunIndex: (
		filter: TenantRunIndexFilter,
		groupBy: TenantRunIndexGroupBy,
	) => Effect.Effect<ReadonlyArray<TenantRunIndexGroup>>
	/** One issue per agent version and error type that failed often enough, newest failure first. */
	readonly listFailureIssues: (
		filter: TenantFailureIssueFilter,
		after: { readonly last_seen_at: number; readonly id: string } | null,
		limit: number,
	) => Effect.Effect<TenantFailureIssuePage>
	readonly getFailureIssue: (
		workspaceId: string,
		id: string,
	) => Effect.Effect<TenantFailureIssue | null>
	/** Sets an issue's status and resolution note. */
	readonly updateFailureIssue: (
		workspaceId: string,
		id: string,
		change: { readonly status: FailureIssueStatus; readonly note?: string | null },
	) => Effect.Effect<FailureIssueUpdate>
	readonly listUsageLedgerRows: (
		filter: TenantUsageLedgerFilter,
		options?: TenantUsageListOptions,
	) => Effect.Effect<TenantUsageListResult>
	/** A method of its own: an object still on older code would drop the person and answer for everyone. */
	readonly listActorUsageRows: (
		actor: string,
		filter: TenantUsageLedgerFilter,
		options?: TenantUsageListOptions,
	) => Effect.Effect<TenantUsageListResult>
	readonly aggregateUsageLedgerSeries: (
		filter: TenantUsageLedgerFilter,
		granularity: TenantUsageSeriesGranularity,
	) => Effect.Effect<TenantUsageSeriesResult>
	/** Erases every record in this object, which must be the workspace's own and never the directory. */
	readonly eraseWorkspaceRecords: (workspaceId: string) => Effect.Effect<void>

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
		readonly expected_metadata_json?: string
		readonly admission?: { readonly paused: boolean; readonly reason: string }
		readonly limits?: {
			readonly requests_per_minute?: WorkspaceRequestsPerMinute
			readonly max_running_sessions?: number
			readonly when_full?: "reject" | "queue"
		}
		readonly event_archive_after_turns?: number | null
		readonly default_model?: WorkspaceModel | null
		readonly default_fast_model?: WorkspaceModel | null
	}) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly archiveWorkspace: (id: string) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly restoreWorkspace: (id: string) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly beginWorkspaceStop: (id: string) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly completeWorkspaceStop: (id: string, requestedAt: number) => Effect.Effect<boolean>
	readonly beginWorkspaceErasure: (
		id: string,
		allowDefault?: boolean,
	) => Effect.Effect<TenantWorkspaceMutationResult>
	/** The deletion of v0.0.9 sends the id alone, after it erased less. */
	readonly completeWorkspaceErasure: (
		id: string,
		done?: { readonly recordsErased: boolean },
	) => Effect.Effect<TenantWorkspaceMutationResult>
	readonly listWorkspaces: (options?: {
		readonly include_archived?: boolean
		readonly name_contains?: string
		readonly order?: "asc" | "desc"
		readonly limit?: number
		readonly cursor?: string
	}) => Effect.Effect<TenantWorkspacePage>

	readonly createNamedApiKey: (input: {
		readonly member_id?: string | null
		readonly created_by_member?: string | null
		readonly id: string
		readonly name: string
		readonly hint: string
		readonly secret_hash: string
		readonly workspace_id: string
		readonly expires_at?: number | null
		readonly scopes?: ReadonlyArray<string> | null
	}) => Effect.Effect<TenantNamedApiKeyRecord>
	readonly getNamedApiKey: (id: string) => Effect.Effect<TenantNamedApiKeyRecord | null>
	readonly getNamedApiKeyByHash: (
		secretHash: string,
	) => Effect.Effect<TenantNamedApiKeyRecord | null>
	readonly recordNamedApiKeyUse: (id: string) => Effect.Effect<void>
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
		readonly idempotency_key_hash?: string
		readonly fingerprint?: string
	}) => Effect.Effect<TenantBudgetCreateResult>
	readonly updateWorkspaceBudget: (input: {
		readonly confirmed?: boolean
		readonly expected?: Pick<
			TenantWorkspaceBudgetRecord,
			"name" | "action" | "hard_limit" | "soft_limit"
		>
		readonly id: string
		readonly workspace_id: string
		readonly name: string
		readonly soft_limit: number
		readonly hard_limit: number
		readonly action: TenantWorkspaceBudgetAction
	}) => Effect.Effect<TenantBudgetUpdateResult>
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
	/** Reports whether blocking workspace budgets apply to a session and whether one is spent. */
	readonly workspaceBudgetAdmission: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly session_id: string
		readonly now_ms?: number
	}) => Effect.Effect<WorkspaceBudgetAdmission>
	/** The blocking budget that stops the session's next model request, and why; null when none does. */
	readonly blockingWorkspaceBudget: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly session_id: string
		readonly now_ms?: number
	}) => Effect.Effect<TenantBudgetStop | null>
	readonly isRunawayOverWorkspaceBudget: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly session_id: string
		readonly now_ms?: number
	}) => Effect.Effect<boolean>
	readonly settleWorkspaceBudgets: (
		input: TenantSettleWorkspaceBudgetsInput,
	) => Effect.Effect<TenantSettleWorkspaceBudgetsResult>
	readonly readTurnContext: (
		input: TenantTurnContextInput,
	) => Effect.Effect<TenantTurnContextResult>
	/** Stops counting a session as running when the turn it claimed for never started. */
	readonly releaseRunningClaim: (input: {
		readonly session_id: string
		readonly seq: number
	}) => Effect.Effect<void>
	/** Where a session waits for a running slot; null when it does not. */
	readonly admissionPlace: (sessionId: string) => Effect.Effect<TenantAdmissionPlace | null>
	/** Takes a session out of the admission queue; true when it was waiting there. */
	readonly leaveAdmissionQueue: (sessionId: string) => Effect.Effect<boolean>
	/** Eval sets and runs: see TenantEvalStore. */
	readonly createEvalSet: (
		...args: Parameters<TenantEvalStore["createEvalSet"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["createEvalSet"]>>
	readonly getEvalSet: (
		...args: Parameters<TenantEvalStore["getEvalSet"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["getEvalSet"]>>
	readonly updateEvalSet: (
		...args: Parameters<TenantEvalStore["updateEvalSet"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["updateEvalSet"]>>
	readonly deleteEvalSet: (
		...args: Parameters<TenantEvalStore["deleteEvalSet"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["deleteEvalSet"]>>
	readonly listEvalSets: (
		...args: Parameters<TenantEvalStore["listEvalSets"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["listEvalSets"]>>
	readonly claimedEvalRun: (
		...args: Parameters<TenantEvalStore["claimedEvalRun"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["claimedEvalRun"]>>
	readonly createEvalRun: (
		...args: Parameters<TenantEvalStore["createEvalRun"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["createEvalRun"]>>
	readonly getEvalRun: (
		...args: Parameters<TenantEvalStore["getEvalRun"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["getEvalRun"]>>
	readonly completeEvalRun: (
		...args: Parameters<TenantEvalStore["completeEvalRun"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["completeEvalRun"]>>
	readonly listEvalRuns: (
		...args: Parameters<TenantEvalStore["listEvalRuns"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["listEvalRuns"]>>
	readonly keepEvalCaseGrades: (
		...args: Parameters<TenantEvalStore["keepEvalCaseGrades"]>
	) => Effect.Effect<ReturnType<TenantEvalStore["keepEvalCaseGrades"]>>

	readonly registerWebhookDirectory: (webhookId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupWebhookWorkspace: (webhookId: string) => Effect.Effect<string | null>
	readonly getWebhookEndpoint: (id: string) => Effect.Effect<TenantWebhookEndpointRecord | null>
	readonly createWebhookEndpoint: (input: {
		readonly id: string
		readonly workspace_id: string
		readonly url: string
		readonly description: string
		readonly event_types: string
		readonly filters?: string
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
		readonly filters?: string | null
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
		readonly catalog?: CredentialCatalogSource
		readonly connect?: ConnectMatch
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
		readonly auth_json?: string
		readonly catalog?: CredentialCatalogSource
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
	readonly getMcpEventSubscription: (
		id: string,
	) => Effect.Effect<TenantMcpEventSubscriptionRecord | null>
	readonly configureMcpEventSubscription: (input: {
		readonly id: string
		readonly configuration: TenantMcpEventConfiguration
	}) => Effect.Effect<{
		readonly configured: boolean
		readonly subscription: TenantMcpEventSubscriptionRecord | null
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
	// ─── Resource directories ────────────────────────────────────────────────
	readonly registerFileDirectory: (fileId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupFileWorkspace: (fileId: string) => Effect.Effect<string | null>
	readonly registerEnvironmentDirectory: (
		environmentId: string,
		workspaceId: string,
	) => Effect.Effect<void>
	readonly lookupEnvironmentWorkspace: (environmentId: string) => Effect.Effect<string | null>
	readonly registerAgentDirectory: (agentId: string, workspaceId: string) => Effect.Effect<void>
	readonly lookupAgentWorkspace: (agentId: string) => Effect.Effect<string | null>
	readonly registerArtifactDirectory: (
		artifactId: string,
		workspaceId: string,
	) => Effect.Effect<void>
	readonly lookupArtifactWorkspace: (artifactId: string) => Effect.Effect<string | null>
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
	/** Ids of every vault or session in the deployment after `after`, in id order, for custody sweeps. */
	readonly listCustodyHolders: (input: {
		readonly kind: "vault" | "session"
		readonly after: string
		readonly limit: number
	}) => Effect.Effect<ReadonlyArray<string>>
	readonly lookupSessionDirectory: (sessionId: string) => Effect.Effect<{
		readonly workspace_id: string
		readonly agent_id: string
		readonly environment_id: string
	} | null>
	readonly deleteSessionDirectory: (sessionId: string) => Effect.Effect<void>
	readonly registerAutomationDirectory: (
		automationId: string,
		workspaceId: string,
	) => Effect.Effect<void>
	readonly lookupAutomationWorkspace: (automationId: string) => Effect.Effect<string | null>
	readonly deleteAutomationDirectory: (automationId: string) => Effect.Effect<void>
	// ─── Files ───────────────────────────────────────────────────────────────
	readonly confirmResourceEvent: (
		id: string,
		event: "file.created" | "artifact.created" | "artifact.version_added",
		version: number,
	) => Effect.Effect<void>
	readonly getFile: (id: string) => Effect.Effect<TenantFileRecord | null>
	readonly getFiles: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<TenantFileRecord>>
	readonly reserveFile: (input: {
		readonly id: string
		readonly workspace_id: string
	}) => Effect.Effect<TenantFileReserveResult>
	readonly expireFileReservation: (id: string, reservation: number) => Effect.Effect<boolean>
	readonly createFile: (input: {
		readonly pending_creation_origin?: string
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
		/** The session whose message the image was sent inside; the file goes with it until something else names it. */
		readonly image_of_session?: string
	}) => Effect.Effect<TenantFileCreateResult>
	readonly pendingSessionCleanup: (workspace: string) => Effect.Effect<ReadonlyArray<string>>
	/** With `reusable` the workspace also forgets the session, whose ID a retry may open again. */
	readonly confirmSessionCleanup: (
		workspace: string,
		id: string,
		reusable?: boolean,
	) => Effect.Effect<void>
	readonly beginRecordErasure: (workspaceId: string) => Effect.Effect<void>
	readonly eraseWorkspaceBytePage: (
		workspaceId: string,
	) => Effect.Effect<ReturnType<TenantStore["eraseWorkspaceBytePage"]>>
	readonly confirmBytePurge: (kind: ByteKind, id: string) => Effect.Effect<void>
	readonly deleteFile: (id: string) => Effect.Effect<TenantFileRecord | null>
	/** The file, for a use that outlasts the message it came with: it no longer goes with a session. */
	readonly keepFile: (id: string) => Effect.Effect<TenantFileRecord | null>
	/** Keeps every image sent inside the session's messages so far. */
	readonly keepSessionImages: (sessionId: string) => Effect.Effect<void>
	/** Deletes a batch of the images that go with a session; true when more are left. */
	readonly deleteSessionImages: (sessionId: string) => Effect.Effect<boolean>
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
	readonly deleteEnvironmentV2: (id: string) => Effect.Effect<TenantEnvironmentDeletion>
	readonly pageEnvironmentIds: (
		workspaceId: string,
		after: { readonly id: string; readonly created_at: number } | null,
		limit: number,
	) => Effect.Effect<ReturnType<TenantStore["pageEnvironmentIds"]>>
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
	readonly createAgentUnlessNamed: TenantObjectShape["createAgentV2"]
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
		readonly model_fallbacks?: string
		readonly has_system: boolean
		readonly system: string
		readonly has_description: boolean
		readonly description: string
		readonly mcp_servers: string
		readonly tools: string
		readonly skills: string
		readonly skill_history: string
		readonly subagents: string
		readonly requires_action_timeout_seconds?: number
		readonly git_identity?: string
		readonly default_model_spend_limit_micro_usd?: number | null
		readonly memory_stores?: string
		readonly turn_timeout_seconds?: number | null
		readonly stream_idle_timeout_seconds?: number | null
		readonly max_identical_tool_calls?: number | null
		readonly max_tool_calls_per_turn?: number | null
		readonly handoff_tools?: string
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
		readonly model_fallbacks?: string
		readonly has_system: boolean
		readonly system: string
		readonly has_description: boolean
		readonly description: string
		readonly mcp_servers: string
		readonly tools: string
		readonly skills: string
		readonly skill_history: string
		readonly subagents: string
		readonly requires_action_timeout_seconds?: number
		readonly git_identity?: string
		readonly default_model_spend_limit_micro_usd?: number | null
		readonly memory_stores?: string
		readonly turn_timeout_seconds?: number | null
		readonly stream_idle_timeout_seconds?: number | null
		readonly max_identical_tool_calls?: number | null
		readonly max_tool_calls_per_turn?: number | null
		readonly handoff_tools?: string
		readonly experiment?: ExperimentChange
		readonly clear_draft?: boolean
		readonly metadata_json: string
	}) => Effect.Effect<TenantAgentMutationResult>
	readonly setAgentDraftV2: (input: {
		readonly id: string
		readonly expected_version: number
		readonly draft_json: string
	}) => Effect.Effect<TenantAgentMutationResult>
	readonly archiveAgentV2: (input: {
		readonly id: string
		readonly expected_version?: number | null
	}) => Effect.Effect<TenantAgentMutationResult>
	readonly listAgentsV2: (options: {
		readonly workspace_id: string
		readonly include_archived?: boolean
		readonly model_id?: string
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
		readonly pending_creation?: boolean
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
		readonly publish_version?: boolean
		readonly id: string
		readonly expected_version: number
		readonly manifest: string
		readonly capabilities: string
		readonly made_from: string
		readonly version_request: string
		readonly file_count: number
		readonly total_bytes: number
	}) => Effect.Effect<TenantArtifactMutationResult>
	readonly deleteArtifactV2: (id: string) => Effect.Effect<TenantArtifactRecord | null>
	readonly skillUsers: (
		workspaceId: string,
		artifactId: string,
	) => Effect.Effect<ReadonlyArray<TenantSkillUser>>
	readonly deleteUnusedArtifact: (
		workspaceId: string,
		id: string,
	) => Effect.Effect<TenantArtifactDeletion>
	readonly deleteUnusedArtifactIfVersion: (
		workspaceId: string,
		id: string,
		expectedVersion: number,
	) => Effect.Effect<TenantConditionalArtifactDeletion>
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
		readonly for_deletion?: boolean
	}) => Effect.Effect<TenantMemoryStoreArchival>
	readonly deleteMemoryStoreV2: (id: string) => Effect.Effect<TenantMemoryStoreRecord | null>
	readonly deleteMemoryStorePage: (
		workspaceId: string,
		after: { readonly id: string; readonly created_at: number } | null,
		limit: number,
	) => Effect.Effect<ReadonlyArray<TenantMemoryStoreRecord>>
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
		includeDeleted?: true,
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
		readonly redaction?: true
		readonly max_memories: number
		readonly commit_id?: string | null
		readonly session_id?: string | null
	}) => Effect.Effect<TenantMemoryWriteResult>
	/** Sessions of an Agent with events the notes file has not folded in, oldest first. */
	readonly consolidationSources: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly memory_store_id: string
		readonly path: string
		readonly after_session_id?: string
		readonly limit: number
	}) => Effect.Effect<ReadonlyArray<TenantConsolidationSource>>
	/** Writes the notes file, when given, and moves the Sessions' marks with it, or neither. */
	readonly commitConsolidation: (input: {
		readonly memory_store_id: string
		readonly path: string
		readonly write: Omit<TenantMemoryWriteInput, "now_ms"> | null
		readonly marks: ReadonlyArray<TenantConsolidationMark>
	}) => Effect.Effect<TenantMemoryWriteResult | { readonly status: "marked" }>
	readonly deleteMemoryV2: (input: {
		readonly memory_store_id: string
		readonly path?: string
		readonly id?: string
		readonly expected_content_sha256?: string
	}) => Effect.Effect<TenantMemoryDeleteResult>
	readonly pageMemoryIndex: (options: {
		readonly memory_store_id: string
		readonly path_prefix: string
		readonly direct_children_only: boolean
		readonly after_path: string
		readonly limit: number
	}) => Effect.Effect<TenantMemoryIndexPage>
	readonly claimAutomationResourceRefs: (input: {
		readonly automation_id: string
		readonly workspace_id: string
		readonly creating?: { readonly parent_session_id: string | null }
		readonly agent_ids: ReadonlyArray<string>
		readonly environment_ids: ReadonlyArray<string>
		readonly agent_versions?: ReadonlyArray<string>
		readonly artifact_ids?: ReadonlyArray<string>
		readonly saved?: ReadonlyArray<string>
		readonly memory_stores?: ReadonlyArray<AutomationMemoryStoreRef>
		readonly epoch?: number
		readonly reserve?: boolean
		readonly allow_archived?: boolean
	}) => Effect.Effect<TenantAutomationResourceClaimResult>
	readonly clearAutomationResourceRefs: (automationId: string) => Effect.Effect<void>
}

/** Lets Tenant alarms ask the byte owner to purge a tombstoned resource and confirm completion. */
export const TenantBytePurge = Context.Reference<(kind: ByteKind, id: string) => Promise<void>>(
	"@checkfu/api/TenantBytePurge",
	{ defaultValue: () => () => Promise.reject(new Error("No byte owner binding")) },
)

/** Lets Tenant alarms publish that a file reached the end of its lifetime, from the Worker that has the publishers. */
export const TenantFileExpired = Context.Reference<(file: TenantFileRecord) => Promise<void>>(
	"@checkfu/api/TenantFileExpired",
	{ defaultValue: () => () => Promise.reject(new Error("No publisher binding")) },
)

/** Live `TenantDO` Durable Object implementation backed by SQLite storage and scheduled alarms. */
export const TenantDOLive = TenantDO.make(
	Effect.map(
		Effect.all({
			state: Cloudflare.DurableObjectState,
			telemetry: readTurnTelemetryReporter,
			writer: MetricWriter,
			purge: TenantBytePurge,
			announceExpired: TenantFileExpired,
			alarmPlatform: makeObjectAlarms("TenantDO"),
		}),
		({ state, telemetry, writer, purge, announceExpired, alarmPlatform }) => {
			const { storage } = state.raw
			const sql = wrapDurableObjectSql(
				instrumentDurableObjectSql("TenantDO", storage, telemetry, (p) => state.raw.waitUntil(p)),
			)
			let storeInstance: TenantStore | undefined
			let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined
			let retentionAlarmArmed = false

			const alarms = () => (alarmsInstance ??= makeAlarmJobs(sql, alarmPlatform))
			const store = () => {
				if (storeInstance === undefined) {
					storeInstance = makeTenantStore(sql)
					// A migration plans jobs without setting the alarm that runs them.
					state.raw.waitUntil(
						Effect.runPromise(
							Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
								Effect.promise(() => alarms().resume(nowMs)),
							),
						),
					)
				}
				return storeInstance
			}

			const ensureRetentionAlarmArmed = async (nowMs: number): Promise<void> => {
				if (retentionAlarmArmed) {
					return
				}
				store()
				await armTenantRetentionAlarm(sql, alarms(), nowMs)
				retentionAlarmArmed = true
			}

			const withRetentionAlarm = <A>(
				run: (nowMs: number) => A,
				shouldArm: (result: A) => boolean,
			): Effect.Effect<A> =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const result = run(nowMs)
						if (shouldArm(result)) {
							await ensureRetentionAlarmArmed(nowMs)
						}
						return result
					}),
				)

			const createAgent =
				(guard_name: boolean): TenantObjectShape["createAgentV2"] =>
				(input) =>
					withRetentionAlarm(
						(nowMs) => store().createAgentV2({ ...input, guard_name, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					)
			const withStorageCount = <A>(run: (nowMs: number) => A): Effect.Effect<A> =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const result = run(nowMs)
						await armTenantStorageCount(sql, alarms(), nowMs)
						return result
					}),
				)

			const withPurgeAlarm = <A>(remove: (now: number) => A): Effect.Effect<A> =>
				Effect.flatMap(Clock.currentTimeMillis, (now) =>
					Effect.promise(async () => {
						const removed = remove(now)
						await alarms().syncPlatformAlarm()
						return removed
					}),
				)

			const observe = observeDatabase("TenantDO", sql, writer)
			const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const currentStore = store()
						const currentAlarms = alarms()
						await runTenantAlarmJobs(currentStore, currentAlarms, nowMs, {
							purge,
							announceExpired,
							observePurge: (kind, overdue, age, success) =>
								state.raw.waitUntil(
									Effect.runPromise(
										writer({
											indexes: ["delivery_observed"],
											blobs: [
												"delivery_observed",
												`${kind}_purge`,
												success ? "delivered" : "delayed",
												success ? "none" : "recipient",
											],
											doubles: [overdue, age],
										}),
									),
								),
							onRetentionArmedChange: (armed) => {
								retentionAlarmArmed = armed
							},
						})
					}),
				).pipe(Effect.ensuring(observe))

			return Effect.succeed<TenantObjectShape & Cloudflare.DurableObjectShape>({
				alarm,
				...tenantCalls(store),
				recordListingRows: (rows, links, allMemoryStores) =>
					withRetentionAlarm(
						() => store().recordListingRows(rows, links, allMemoryStores),
						() => rows.some((row) => row.status === 2),
					),
				insertAuditChainRow: (row) =>
					withRetentionAlarm(
						() => store().insertAuditChainRow(row),
						() => true,
					),
				recordUsageSettlement: (entry) =>
					Effect.promise(async () => {
						const settled = store().recordUsageSettlement(entry)
						await ensureRetentionAlarmArmed(entry.occurred_at_ms)
						return settled.alerts
					}),
				recordTimeUsage: (entry) =>
					Effect.promise(async () => {
						const settled = store().recordTimeUsage(entry)
						await ensureRetentionAlarmArmed(entry.occurred_at_ms)
						return settled.alerts
					}),
				recordRunIndex: (row) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(async () => {
							store().recordRunIndex(row, nowMs)
							await ensureRetentionAlarmArmed(row.finished_at)
						}),
					),
				claimRun: (input) =>
					withRetentionAlarm(
						(nowMs) => store().claimRun(input, nowMs),
						() => true,
					),
				createWorkspace: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWorkspace({ ...input, now_ms: nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
					),
				appendAuditChainRecord: (input) =>
					withRetentionAlarm(
						() => store().appendAuditChainRecord(input),
						(result) => result.ok,
					),
				createWorkspaceBudget: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWorkspaceBudget({ ...input, now_ms: nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
					),
				settleWorkspaceBudgets: (input) =>
					Effect.promise(async () => {
						const result = store().settleWorkspaceBudgets(input)
						if (result.recorded_budget_ids.length > 0) {
							await ensureRetentionAlarmArmed(input.now_ms)
						}
						return result
					}),
				createEvalRun: (input, key) =>
					withRetentionAlarm(
						() => store().createEvalRun(input, key),
						(result) => result.ok && key !== undefined,
					),
				createWebhookEndpoint: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
					),
				updateWebhookEndpoint: (input) =>
					withRetentionAlarm(
						(nowMs) => store().updateWebhookEndpoint({ ...input, now_ms: input.now_ms ?? nowMs }),
						(result) => result.ok,
					),
				pauseWebhookEndpoint: (id, workspaceId, nowMs) =>
					withRetentionAlarm(
						(clockNow) => store().pauseWebhookEndpoint(id, workspaceId, nowMs ?? clockNow),
						(result) => result.ok,
					),
				resumeWebhookEndpoint: (id, workspaceId, nowMs) =>
					withRetentionAlarm(
						(clockNow) => store().resumeWebhookEndpoint(id, workspaceId, nowMs ?? clockNow),
						(result) => result.ok,
					),
				rotateWebhookSecret: (input) =>
					Effect.promise(async () => {
						const result = store().rotateWebhookSecret(input)
						if (result.ok) {
							await alarms().schedule({
								jobId: webhookExpireSecretJobId(input.id),
								kind: TENANT_WEBHOOK_EXPIRE_SECRET_JOB_KIND,
								dueAt: result.rotated_previous_expires_at,
								policy: "retry",
								payload: {
									webhookId: input.id,
									forRevision: result.rotated_revision,
								},
							})
							if (input.idempotency_key_hash !== undefined) {
								await ensureRetentionAlarmArmed(input.rotated_at)
							}
						}
						return result
					}),
				recordWebhookOutcome: (input) =>
					withRetentionAlarm(
						(nowMs) => store().recordWebhookOutcome({ ...input, now_ms: nowMs }),
						(result) => result !== null,
					),
				deleteWebhookEndpoint: (id, workspaceId) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(async () => {
							const result = store().deleteWebhookEndpoint(id, workspaceId, nowMs)
							if (result.ok) {
								await alarms().cancel(webhookExpireSecretJobId(id))
								await ensureRetentionAlarmArmed(nowMs)
							}
							return result
						}),
					),
				createVault: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createVault({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				createCredential: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createCredential({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				createFile: (input) =>
					Effect.tap(
						withStorageCount((nowMs) => store().createFile({ ...input, now_ms: nowMs })),
						(result) =>
							result.status === "session_deleted" ||
							(result.status === "created" && result.file.expires_at !== null)
								? Effect.promise(() => alarms().syncPlatformAlarm())
								: Effect.void,
					),
				eraseWorkspaceBytePage: (workspaceId) =>
					withPurgeAlarm((now) => store().eraseWorkspaceBytePage(workspaceId, now)),
				deleteFile: (id) => withPurgeAlarm((nowMs) => store().deleteFile(id, nowMs)),
				deleteSessionImages: (sessionId) =>
					withPurgeAlarm((nowMs) => store().deleteSessionImages(sessionId, nowMs)),
				createEnvironmentV2: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createEnvironmentV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				createAgentV2: createAgent(false),
				createAgentUnlessNamed: createAgent(true),
				createArtifactV2: (input) =>
					withStorageCount((nowMs) => store().createArtifactV2({ ...input, now_ms: nowMs })),
				addArtifactVersionV2: (input) =>
					withStorageCount((nowMs) => store().addArtifactVersionV2({ ...input, now_ms: nowMs })),
				deleteArtifactV2: (id) => withPurgeAlarm((nowMs) => store().deleteArtifactV2(id, nowMs)),
				deleteUnusedArtifact: (workspaceId, id) =>
					withPurgeAlarm((nowMs) => store().deleteUnusedArtifact(workspaceId, id, nowMs)),
				deleteUnusedArtifactIfVersion: (workspaceId, id, expectedVersion) =>
					withPurgeAlarm((nowMs) =>
						store().deleteUnusedArtifactIfVersion(workspaceId, id, expectedVersion, nowMs),
					),
				createMemoryStoreV2: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createMemoryStoreV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				writeMemoryV2: (input) =>
					withStorageCount((nowMs) => store().writeMemoryV2({ ...input, now_ms: nowMs })),
				commitConsolidation: (input) =>
					withStorageCount((nowMs) =>
						store().commitConsolidation({
							...input,
							write: input.write === null ? null : { ...input.write, now_ms: nowMs },
						}),
					),
				...previousReleaseCalls(() => {
					store()
					return sql
				}),
			}).pipe(withObjectLogs(() => ({ workspace_id: state.raw.id.name })))
		},
	),
)
