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
	TenantCredentialRecord,
	TenantMcpEventAuthorizeResult,
	TenantMcpEventSubscriptionRecord,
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
		}
	})
