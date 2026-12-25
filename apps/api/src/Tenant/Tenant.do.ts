import { sha256Hex } from "../Sha256Hex.ts"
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
import * as Schema from "effect/Schema"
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
	TenantArtifactPublicAccess,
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
	TenantAutomationResourceClaimResult,
	TenantBudgetCreateResult,
	TenantBudgetMutationResult,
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

/** Strict cross-object input payload schema for `TenantDO.readTurnContext`. */
export const TenantTurnContextInputSchema = Schema.Struct({
	workspace_id: Schema.String,
	agent_id: Schema.String,
	agent_version: Schema.Finite,
	environment_id: Schema.String,
	include_workspace_paused: Schema.Boolean,
	webhook_limit: Schema.NullOr(Schema.Finite),
	claim_running: Schema.optionalKey(
		Schema.Struct({
			session_id: Schema.String,
			seq: Schema.Finite,
			limit: Schema.NullOr(Schema.Finite),
		}),
	),
	now_ms: Schema.optionalKey(Schema.Finite),
})

/** Strict cross-object input payload schema for `TenantDO.settleWorkspaceBudgets`. */
export const TenantSettleWorkspaceBudgetsInputSchema = Schema.Struct({
	workspace_id: Schema.String,
	agent_id: Schema.String,
	session_id: Schema.String,
	request_id: Schema.String,
	total_tokens: Schema.Finite,
	cost_micro_usd: Schema.Finite,
	machine_ms: Schema.optionalKey(Schema.Finite),
	agent_ms: Schema.optionalKey(Schema.Finite),
	record_spend: Schema.Boolean,
	check_runaway: Schema.Boolean,
	/** False when the request's price is unknown; left out by callers that only debit spend. */
	priced: Schema.optionalKey(Schema.Boolean),
	max_count: Schema.Finite,
	now_ms: Schema.Finite,
})

const TenantBudgetAlertSchema = Schema.Struct({
	budget_id: Schema.String,
	event_type: Schema.Literals(["budget.threshold_reached", "budget.exceeded"]),
	period_key: Schema.String,
	limit_units: Schema.Finite,
	occurred_at: Schema.Finite,
})

/** Strict cross-object output payload schema for `TenantDO.settleWorkspaceBudgets`. */
export const TenantSettleWorkspaceBudgetsResultSchema = Schema.Struct({
	recorded_budget_ids: Schema.Array(Schema.String),
	runaway: Schema.Boolean,
	alerts: Schema.Array(TenantBudgetAlertSchema),
})
const webhookExpireSecretJobId = (webhookId: string): string =>
	`tenant:webhook-expire-secret:${webhookId}`

/** RPC surface exposed by a per-tenant `TenantDO` Durable Object. */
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
	/** The runs that pass the filter, newest first. */
	readonly listRunIndex: (
		filter: TenantRunIndexFilter,
		after: { readonly finished_at: number; readonly id: string } | null,
		limit: number,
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
	readonly completeWorkspaceErasure: (id: string) => Effect.Effect<TenantWorkspaceMutationResult>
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
	readonly getFile: (id: string) => Effect.Effect<TenantFileRecord | null>
	readonly getFiles: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<TenantFileRecord>>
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
	readonly pendingSessionCleanup: (workspace: string) => Effect.Effect<ReadonlyArray<string>>
	readonly confirmSessionCleanup: (workspace: string, id: string) => Effect.Effect<void>
	readonly beginRecordErasure: (workspaceId: string) => Effect.Effect<void>
	readonly eraseWorkspaceBytePage: (
		workspaceId: string,
	) => Effect.Effect<ReturnType<TenantStore["eraseWorkspaceBytePage"]>>
	readonly confirmBytePurge: (kind: ByteKind, id: string) => Effect.Effect<void>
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
	/** Sessions of an Agent with events the notes file has not folded in, oldest first. */
	readonly consolidationSources: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly memory_store_id: string
		readonly path: string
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
		readonly agent_ids: ReadonlyArray<string>
		readonly environment_ids: ReadonlyArray<string>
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
				verifyApiKey: (rawKey) =>
					Effect.promise(async () => store().verifyApiKeyHash(await sha256Hex(rawKey))),
				cutSessionTokens: (sessionId, notBefore) =>
					Effect.sync(() => store().cutSessionTokens(sessionId, notBefore)),
				sessionTokensNotBefore: (sessionId) =>
					Effect.sync(() => store().sessionTokensNotBefore(sessionId)),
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
				editingPlatform: (...args) => Effect.sync(() => store().editingPlatform(...args)),
				indexPlatform: (...args) => Effect.sync(() => store().indexPlatform(...args)),
				platformPage: (...args) => Effect.sync(() => store().platformPage(...args)),
				recordListingRows: (rows, links, allMemoryStores) =>
					withRetentionAlarm(
						() => store().recordListingRows(rows, links, allMemoryStores),
						() => rows.some((row) => row.status === 2),
					),
				pageListingRows: (filter, after, limit) =>
					Effect.sync(() => store().pageListingRows(filter, after, limit)),
				getListingRow: (kind, id, workspaceId) =>
					Effect.sync(() => store().getListingRow(kind, id, workspaceId)),
				getListingAgentId: (id, workspaceId) =>
					Effect.sync(() => store().getListingAgentId(id, workspaceId)),
				insertAuditChainRow: (row) =>
					withRetentionAlarm(
						() => store().insertAuditChainRow(row),
						() => true,
					),
				listAuditChainRows: (workspaceId, options) =>
					Effect.sync(() => store().listAuditChainRows(workspaceId, options)),
				listAuditChainRowsChronological: (workspaceId, options) =>
					Effect.sync(() => store().listAuditChainRowsChronological(workspaceId, options)),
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
				keyedRun: (keyHash) => Effect.sync(() => store().keyedRun(keyHash)),
				keepRunAnswer: (input) => Effect.sync(() => store().keepRunAnswer(input)),
				releaseRun: (input) => Effect.sync(() => store().releaseRun(input)),
				listFailureIssues: (filter, after, limit) =>
					Effect.sync(() => store().listFailureIssues(filter, after, limit)),
				getFailureIssue: (workspaceId, id) =>
					Effect.sync(() => store().getFailureIssue(workspaceId, id)),
				updateFailureIssue: (workspaceId, id, change) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().updateFailureIssue(workspaceId, id, change, nowMs),
					),
				createExporter: (...args) => Effect.sync(() => store().createExporter(...args)),
				listExporters: (...args) => Effect.sync(() => store().listExporters(...args)),
				resealExporter: (...args) => Effect.sync(() => store().resealExporter(...args)),
				deleteExporter: (...args) => Effect.sync(() => store().deleteExporter(...args)),
				recordExport: (...args) => Effect.sync(() => store().recordExport(...args)),
				membership: (...args) => Effect.sync(() => store().membership(...args)),
				changeMembership: (...args) => Effect.sync(() => store().changeMembership(...args)),
				activeMember: (...args) => Effect.sync(() => store().activeMember(...args)),
				openDashboard: (...args) => Effect.sync(() => store().openDashboard(...args)),
				getDashboard: (...args) => Effect.sync(() => store().getDashboard(...args)),
				listDashboards: (...args) => Effect.sync(() => store().listDashboards(...args)),
				revokeDashboard: (...args) => Effect.sync(() => store().revokeDashboard(...args)),
				createInvite: (...args) => Effect.sync(() => store().createInvite(...args)),
				listInvites: (...args) => Effect.sync(() => store().listInvites(...args)),
				revokeInvite: (...args) => Effect.sync(() => store().revokeInvite(...args)),
				acceptInvite: (...args) => Effect.sync(() => store().acceptInvite(...args)),
				planExperiment: (...args) => Effect.sync(() => store().planExperiment(...args)),
				getExperiment: (...args) => Effect.sync(() => store().getExperiment(...args)),
				finishExperiment: (...args) => Effect.sync(() => store().finishExperiment(...args)),
				recordExperimentSession: (...args) =>
					Effect.sync(() => store().recordExperimentSession(...args)),
				experimentGoals: (...args) => Effect.sync(() => store().experimentGoals(...args)),
				agentProfiles: (...args) => Effect.sync(() => store().agentProfiles(...args)),
				saveAgentProfile: (...args) => Effect.sync(() => store().saveAgentProfile(...args)),
				oauthGrant: (...args) => Effect.sync(() => store().oauthGrant(...args)),
				createGoal: (...args) => Effect.sync(() => store().createGoal(...args)),
				listGoals: (...args) => Effect.sync(() => store().listGoals(...args)),
				deleteGoal: (...args) => Effect.sync(() => store().deleteGoal(...args)),
				goalRate: (...args) => Effect.sync(() => store().goalRate(...args)),
				writeHistoryStore: (...args) => Effect.sync(() => store().writeHistoryStore(...args)),
				getHistoryStore: (...args) => Effect.sync(() => store().getHistoryStore(...args)),
				listPeople: (...args) => Effect.sync(() => store().listPeople(...args)),
				listRunIndex: (filter, after, limit) =>
					Effect.sync(() => store().listRunIndex(filter, after, limit)),
				groupRunIndex: (filter, groupBy) =>
					Effect.sync(() => store().groupRunIndex(filter, groupBy)),
				listUsageLedgerRows: (filter, options) =>
					Effect.sync(() => store().listUsageLedgerRows(filter, options)),
				aggregateUsageLedgerSeries: (filter, granularity) =>
					Effect.sync(() => store().aggregateUsageLedgerSeries(filter, granularity)),
				eraseWorkspaceRecords: (workspaceId) =>
					Effect.sync(() => store().eraseWorkspaceRecords(workspaceId)),

				// Control Plane
				getWorkspace: (id) => Effect.sync(() => store().getWorkspace(id)),
				ensureDefaultWorkspace: () =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().ensureDefaultWorkspace(nowMs)),
				createWorkspace: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWorkspace({ ...input, now_ms: nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
					),
				updateWorkspace: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().updateWorkspace({ ...input, now_ms: nowMs }),
					),
				archiveWorkspace: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().archiveWorkspace(id, nowMs)),
				restoreWorkspace: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().restoreWorkspace(id, nowMs)),
				beginWorkspaceStop: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().beginWorkspaceStop(id, nowMs)),
				completeWorkspaceStop: (id, requestedAt) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().completeWorkspaceStop(id, requestedAt, nowMs),
					),
				beginWorkspaceErasure: (id, allowDefault) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().beginWorkspaceErasure(id, allowDefault, nowMs),
					),
				completeWorkspaceErasure: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().completeWorkspaceErasure(id, nowMs),
					),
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
				recordNamedApiKeyUse: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().recordNamedApiKeyUse(id, nowMs)),
				archiveNamedApiKey: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().archiveNamedApiKey(id, nowMs)),
				listNamedApiKeys: (options) => Effect.sync(() => store().listNamedApiKeys(options)),

				getAuditChainHead: (workspaceId) =>
					Effect.sync(() => store().getAuditChainHead(workspaceId)),
				appendAuditChainRecord: (input) =>
					withRetentionAlarm(
						() => store().appendAuditChainRecord(input),
						(result) => result.ok,
					),

				getWorkspaceBudget: (id) => Effect.sync(() => store().getWorkspaceBudget(id)),
				createWorkspaceBudget: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createWorkspaceBudget({ ...input, now_ms: nowMs }),
						(result) => result.ok && result.created && input.idempotency_key_hash !== undefined,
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
				workspaceBudgetAdmission: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().workspaceBudgetAdmission({
							...input,
							now_ms: input.now_ms ?? nowMs,
						}),
					),
				blockingWorkspaceBudget: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().blockingWorkspaceBudget({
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
				settleWorkspaceBudgets: (input) =>
					Effect.promise(async () => {
						const result = store().settleWorkspaceBudgets(input)
						if (result.recorded_budget_ids.length > 0) {
							await ensureRetentionAlarmArmed(input.now_ms)
						}
						return result
					}),
				readTurnContext: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().readTurnContext({
							...input,
							now_ms: input.now_ms ?? nowMs,
						}),
					),

				releaseRunningClaim: (input) => Effect.sync(() => store().releaseRunningClaim(input)),
				admissionPlace: (sessionId) => Effect.sync(() => store().admissionPlace(sessionId)),
				leaveAdmissionQueue: (sessionId) =>
					Effect.sync(() => store().leaveAdmissionQueue(sessionId)),
				createEvalSet: (...args) => Effect.sync(() => store().createEvalSet(...args)),
				getEvalSet: (...args) => Effect.sync(() => store().getEvalSet(...args)),
				updateEvalSet: (...args) => Effect.sync(() => store().updateEvalSet(...args)),
				deleteEvalSet: (...args) => Effect.sync(() => store().deleteEvalSet(...args)),
				listEvalSets: (...args) => Effect.sync(() => store().listEvalSets(...args)),
				listEvalRuns: (...args) => Effect.sync(() => store().listEvalRuns(...args)),
				claimedEvalRun: (...args) => Effect.sync(() => store().claimedEvalRun(...args)),
				createEvalRun: (input, key) =>
					withRetentionAlarm(
						() => store().createEvalRun(input, key),
						(result) => result.ok && key !== undefined,
					),
				getEvalRun: (...args) => Effect.sync(() => store().getEvalRun(...args)),
				completeEvalRun: (...args) => Effect.sync(() => store().completeEvalRun(...args)),
				keepEvalCaseGrades: (...args) => Effect.sync(() => store().keepEvalCaseGrades(...args)),

				registerWebhookDirectory: (webhookId, workspaceId) =>
					Effect.sync(() => store().registerWebhookDirectory(webhookId, workspaceId)),
				lookupWebhookWorkspace: (webhookId) =>
					Effect.sync(() => store().lookupWebhookWorkspace(webhookId)),
				getWebhookEndpoint: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().getWebhookEndpoint(id, nowMs)),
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
				expirePreviousWebhookSecret: (id, forRevision) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().expirePreviousWebhookSecret(id, forRevision, nowMs),
					),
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
					withRetentionAlarm(
						(nowMs) => store().createVault({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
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
					withRetentionAlarm(
						(nowMs) => store().createCredential({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				confirmCredentialStored: (input) =>
					Effect.sync(() => store().confirmCredentialStored(input)),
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
				listCustodyHolders: (input) => Effect.sync(() => store().listCustodyHolders(input)),
				lookupSessionDirectory: (sessionId) =>
					Effect.sync(() => store().lookupSessionDirectory(sessionId)),
				deleteSessionDirectory: (sessionId) =>
					Effect.sync(() => store().deleteSessionDirectory(sessionId)),
				registerAutomationDirectory: (automationId, workspaceId) =>
					Effect.sync(() => store().registerAutomationDirectory(automationId, workspaceId)),
				lookupAutomationWorkspace: (automationId) =>
					Effect.sync(() => store().lookupAutomationWorkspace(automationId)),
				deleteAutomationDirectory: (automationId) =>
					Effect.sync(() => store().deleteAutomationDirectory(automationId)),
				getFile: (id) => Effect.sync(() => store().getFile(id)),
				getFiles: (ids) => Effect.sync(() => store().getFiles(ids)),
				reserveFile: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().reserveFile({ ...input, now_ms: nowMs }),
					),
				expireFileReservation: (id, reservation) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().expireFileReservation(id, reservation, nowMs),
					),
				createFile: (input) =>
					Effect.tap(
						withStorageCount((nowMs) => store().createFile({ ...input, now_ms: nowMs })),
						(result) =>
							result.status === "created" && result.file.expires_at !== null
								? Effect.promise(() => alarms().syncPlatformAlarm())
								: Effect.void,
					),
				pendingSessionCleanup: (workspace) =>
					Effect.sync(() => store().pendingSessionCleanup(workspace)),
				confirmSessionCleanup: (workspace, id) =>
					Effect.sync(() => store().confirmSessionCleanup(workspace, id)),
				beginRecordErasure: (workspaceId) =>
					Effect.sync(() => store().beginRecordErasure(workspaceId)),
				eraseWorkspaceBytePage: (workspaceId) =>
					withPurgeAlarm((now) => store().eraseWorkspaceBytePage(workspaceId, now)),
				confirmBytePurge: (kind, id) => Effect.sync(() => store().confirmBytePurge(kind, id)),
				deleteFile: (id) => withPurgeAlarm((nowMs) => store().deleteFile(id, nowMs)),
				listFiles: (options) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().listFiles({ ...options, now_ms: nowMs }),
					),
				getEnvironmentV2: (id) => Effect.sync(() => store().getEnvironmentV2(id)),
				createEnvironmentV2: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createEnvironmentV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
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
					withRetentionAlarm(
						(nowMs) => store().createAgentV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				updateAgentV2: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().updateAgentV2({ ...input, now_ms: nowMs }),
					),
				setAgentDraftV2: (input) => Effect.sync(() => store().setAgentDraftV2(input)),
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
					withStorageCount((nowMs) => store().createArtifactV2({ ...input, now_ms: nowMs })),
				addArtifactVersionV2: (input) =>
					withStorageCount((nowMs) => store().addArtifactVersionV2({ ...input, now_ms: nowMs })),
				publishArtifactV2: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().publishArtifactV2({ ...input, now_ms: nowMs }),
					),
				unpublishArtifactV2: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().unpublishArtifactV2(id, nowMs)),
				deleteArtifactV2: (id) => withPurgeAlarm((nowMs) => store().deleteArtifactV2(id, nowMs)),
				listArtifactsV2: (options) => Effect.sync(() => store().listArtifactsV2(options)),
				listArtifactVersionsV2: (options) =>
					Effect.sync(() => store().listArtifactVersionsV2(options)),
				getMemoryStoreV2: (id) => Effect.sync(() => store().getMemoryStoreV2(id)),
				createMemoryStoreV2: (input) =>
					withRetentionAlarm(
						(nowMs) => store().createMemoryStoreV2({ ...input, now_ms: nowMs }),
						(result) => result.status === "created" && input.idempotency_key_hash !== undefined,
					),
				updateMemoryStoreV2: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().updateMemoryStoreV2({ ...input, now_ms: nowMs }),
					),
				archiveMemoryStoreV2: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().archiveMemoryStoreV2({ ...input, now_ms: nowMs }),
					),
				deleteMemoryStorePage: (workspaceId, after, limit) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().deleteMemoryStorePage(workspaceId, after, limit, nowMs),
					),
				deleteMemoryStoreV2: (id) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => store().deleteMemoryStoreV2(id, nowMs)),
				listMemoryStoresV2: (options) => Effect.sync(() => store().listMemoryStoresV2(options)),
				getMemoryV2: (storeId, memoryId) =>
					Effect.sync(() => store().getMemoryV2(storeId, memoryId)),
				getMemoryByPathV2: (storeId, path) =>
					Effect.sync(() => store().getMemoryByPathV2(storeId, path)),
				writeMemoryV2: (input) =>
					withStorageCount((nowMs) => store().writeMemoryV2({ ...input, now_ms: nowMs })),
				consolidationSources: (input) => Effect.sync(() => store().consolidationSources(input)),
				commitConsolidation: (input) =>
					withStorageCount((nowMs) =>
						store().commitConsolidation({
							...input,
							write: input.write === null ? null : { ...input.write, now_ms: nowMs },
						}),
					),
				deleteMemoryV2: (input) =>
					Effect.map(Clock.currentTimeMillis, (nowMs) =>
						store().deleteMemoryV2({ ...input, now_ms: nowMs }),
					),
				pageMemoryIndex: (options) => Effect.sync(() => store().pageMemoryIndex(options)),
				claimAutomationResourceRefs: (input) =>
					Effect.sync(() => store().claimAutomationResourceRefs(input)),
				clearAutomationResourceRefs: (automationId) =>
					Effect.sync(() => store().clearAutomationResourceRefs(automationId)),
				...previousReleaseCalls(() => {
					store()
					return sql
				}),
			}).pipe(withObjectLogs(() => ({ workspace_id: state.raw.id.name })))
		},
	),
)
