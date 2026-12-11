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
	TenantStore,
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
}

export class TenantClient extends Context.Service<TenantClient, TenantClientService>()(
	"@checkfu/api/TenantClient",
) {}

const makeClientService = (forTenant: (tenantId: string) => TenantStub): TenantClientService => {
	const directory = forTenant(DEFAULT_WORKSPACE_ID)
	const resolveWebhookWorkspace = (webhookId: string): Effect.Effect<string> =>
		Effect.map(directory.lookupWebhookWorkspace(webhookId), (ws) => ws ?? DEFAULT_WORKSPACE_ID)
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
	}
}

export const TenantClientLive = Layer.effect(
	TenantClient,
	Effect.gen(function* () {
		const namespace = yield* TenantDO.from(Cloudflare.Worker.ref(TenantWorker))
		const where = yield* Effect.orDie(placement)
		const runtime = yield* Cloudflare.Worker
		const stubs = placedStub(namespace, where)
		const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A> =>
			effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)

		const stubFor = (tenantId: string): TenantStub => {
			const s = stubs(tenantId)
			return {
				ensureTenant: (id, name) => run(s.ensureTenant(id, name)),
				ensureDefaultEnvironment: (id) => run(s.ensureDefaultEnvironment(id)),
				verifyApiKey: (rawKey) => run(s.verifyApiKey(rawKey)),
				createApiKey: (input) => run(s.createApiKey(input)),
				revokeApiKey: (id) => run(s.revokeApiKey(id)),
				putAgent: (input) => run(s.putAgent(input)),
				getAgent: (id) => run(s.getAgent(id)),
				listAgents: (options) => run(s.listAgents(options)),
				putEnvironment: (input) => run(s.putEnvironment(input)),
				getEnvironment: (id) => run(s.getEnvironment(id)),
				createSessionIndex: (input) => run(s.createSessionIndex(input)),
				getSessionIndex: (id) => run(s.getSessionIndex(id)),
				findActiveSessionByReuseKey: (reuseKey) => run(s.findActiveSessionByReuseKey(reuseKey)),
				syncSessionStatus: (input) => run(s.syncSessionStatus(input)),
				listSessionsIndex: (options) => run(s.listSessionsIndex(options)),
				putBudget: (input) => run(s.putBudget(input)),
				isBlockedByBudget: (input) => run(s.isBlockedByBudget(input)),
				settleUsageBatch: (items) => run(s.settleUsageBatch(items)),
				appendAuditEvent: (input) => run(s.appendAuditEvent(input)),
				listAuditEvents: (options) => run(s.listAuditEvents(options)),
				recordListingRows: (rows, mounts) => run(s.recordListingRows(rows, mounts)),
				pageListingRows: (filter, after, limit) => run(s.pageListingRows(filter, after, limit)),
				getListingRow: (kind, id, wsId) => run(s.getListingRow(kind, id, wsId)),
				insertAuditChainRow: (row) => run(s.insertAuditChainRow(row)),
				listAuditChainRows: (wsId, options) => run(s.listAuditChainRows(wsId, options)),
				listAuditChainRowsChronological: (wsId, action) =>
					run(s.listAuditChainRowsChronological(wsId, action)),
				deleteAuditChainRowsByWorkspace: (wsId) => run(s.deleteAuditChainRowsByWorkspace(wsId)),
				recordUsageLedgerRow: (entry) => run(s.recordUsageLedgerRow(entry)),
				listUsageLedgerRows: (filter, options) => run(s.listUsageLedgerRows(filter, options)),
				listUsageLedgerRowsChronological: (filter) =>
					run(s.listUsageLedgerRowsChronological(filter)),
				deleteUsageLedgerRowsBySession: (wsId, sessionId) =>
					run(s.deleteUsageLedgerRowsBySession(wsId, sessionId)),
				deleteUsageLedgerRowsByWorkspace: (wsId) => run(s.deleteUsageLedgerRowsByWorkspace(wsId)),
				getWorkspace: (id) => run(s.getWorkspace(id)),
				ensureDefaultWorkspace: () => run(s.ensureDefaultWorkspace()),
				createWorkspace: (input) => run(s.createWorkspace(input)),
				updateWorkspace: (input) => run(s.updateWorkspace(input)),
				archiveWorkspace: (id) => run(s.archiveWorkspace(id)),
				restoreWorkspace: (id) => run(s.restoreWorkspace(id)),
				beginWorkspaceErasure: (id, allowDefault) => run(s.beginWorkspaceErasure(id, allowDefault)),
				completeWorkspaceErasure: (id) => run(s.completeWorkspaceErasure(id)),
				listWorkspaces: (options) => run(s.listWorkspaces(options)),
				createNamedApiKey: (input) => run(s.createNamedApiKey(input)),
				getNamedApiKey: (id) => run(s.getNamedApiKey(id)),
				getNamedApiKeyByHash: (hash) => run(s.getNamedApiKeyByHash(hash)),
				archiveNamedApiKey: (id) => run(s.archiveNamedApiKey(id)),
				listNamedApiKeys: (options) => run(s.listNamedApiKeys(options)),
				getAuditChainHead: (wsId) => run(s.getAuditChainHead(wsId)),
				appendAuditChainRecord: (input) => run(s.appendAuditChainRecord(input)),
				getWorkspaceBudget: (id) => run(s.getWorkspaceBudget(id)),
				createWorkspaceBudget: (input) => run(s.createWorkspaceBudget(input)),
				updateWorkspaceBudget: (input) => run(s.updateWorkspaceBudget(input)),
				pauseWorkspaceBudget: (id, wsId) => run(s.pauseWorkspaceBudget(id, wsId)),
				resumeWorkspaceBudget: (id, wsId) => run(s.resumeWorkspaceBudget(id, wsId)),
				archiveWorkspaceBudget: (id, wsId) => run(s.archiveWorkspaceBudget(id, wsId)),
				listWorkspaceBudgets: (options) => run(s.listWorkspaceBudgets(options)),
				getMatchingActiveBudgetIds: (input) => run(s.getMatchingActiveBudgetIds(input)),
				recordWorkspaceBudgetSpend: (input) => run(s.recordWorkspaceBudgetSpend(input)),
				isBlockedByWorkspaceBudget: (input) => run(s.isBlockedByWorkspaceBudget(input)),
				isRunawayOverWorkspaceBudget: (input) => run(s.isRunawayOverWorkspaceBudget(input)),
				getErasureJob: (id) => run(s.getErasureJob(id)),
				openErasureJob: (input) => run(s.openErasureJob(input)),
				advanceErasureJobStage: (input) => run(s.advanceErasureJobStage(input)),
				markErasureJobBlocked: (input) => run(s.markErasureJobBlocked(input)),
				retryErasureJob: (id, wsId) => run(s.retryErasureJob(id, wsId)),
				completeErasureJob: (input) => run(s.completeErasureJob(input)),
				listErasureJobs: (options) => run(s.listErasureJobs(options)),
				registerWebhookDirectory: (webhookId, wsId) =>
					run(s.registerWebhookDirectory(webhookId, wsId)),
				lookupWebhookWorkspace: (webhookId) => run(s.lookupWebhookWorkspace(webhookId)),
				getWebhookEndpoint: (id) => run(s.getWebhookEndpoint(id)),
				createWebhookEndpoint: (input) => run(s.createWebhookEndpoint(input)),
				updateWebhookEndpoint: (input) => run(s.updateWebhookEndpoint(input)),
				pauseWebhookEndpoint: (id, wsId, nowMs) => run(s.pauseWebhookEndpoint(id, wsId, nowMs)),
				resumeWebhookEndpoint: (id, wsId, nowMs) => run(s.resumeWebhookEndpoint(id, wsId, nowMs)),
				rotateWebhookSecret: (input) => run(s.rotateWebhookSecret(input)),
				expirePreviousWebhookSecret: (id, forRev) => run(s.expirePreviousWebhookSecret(id, forRev)),
				recordWebhookOutcome: (input) => run(s.recordWebhookOutcome(input)),
				deleteWebhookEndpoint: (id, wsId) => run(s.deleteWebhookEndpoint(id, wsId)),
				listWebhookEndpoints: (options) => run(s.listWebhookEndpoints(options)),
				getWebhookSubscriptionAt: (webhookId, occurredAt) =>
					run(s.getWebhookSubscriptionAt(webhookId, occurredAt)),
				listWebhookSubscriptionHistory: (webhookId) =>
					run(s.listWebhookSubscriptionHistory(webhookId)),
			}
		}

		return makeClientService(stubFor)
	}),
)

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
		}
	})
