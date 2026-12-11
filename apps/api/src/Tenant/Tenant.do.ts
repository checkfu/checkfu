import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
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
	TenantMetaRecord,
	TenantStore,
	UsageSettlementItem,
	UsageSettlementOutcome,
} from "./TenantStore.ts"

const AUDIT_PRUNE_JOB_ID = "tenant:audit-retention-prune"
const AUDIT_PRUNE_JOB_KIND = "audit_retention_prune"
const AUDIT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface TenantObjectShape {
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
		})
	}),
)
