import * as Cloudflare from "@alchemy.run/cloudflare"
import { DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS } from "@checkfu/sdk/Limits"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { isObjectUpdating, orDieObjectUpdating, placedStub, placement } from "../Placement.ts"
import type { TenantRpcRole } from "../Sqlite/TurnTelemetry.ts"
import { readTurnTelemetryReporter, traceRpcEffect } from "../Sqlite/TurnTelemetry.ts"
import type { TenantObjectShape } from "./Tenant.do.ts"
import type { TenantWorkspaceRecord } from "./TenantControlPlaneStore.ts"
import { tenantCallsWithoutAlarms } from "./TenantCalls.ts"
import type {
	TenantArtifactRecord,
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
import { TenantDO, TenantWorker } from "./TenantWorkerDef.ts"

/** Typed RPC stub for interacting with a single `TenantDO` instance. */
export type TenantStub = TenantObjectShape

/** A file is deleted from the moment its lifetime ends, also before the tenant's alarm has run. */
const fileAt = (file: TenantFileRecord, nowMs: number): TenantFileRecord =>
	file.status === "ready" && file.expires_at !== null && file.expires_at <= nowMs
		? { ...file, status: "deleted" }
		: file

const untilFilesExpire = (tenant: TenantStub): TenantStub => ({
	...tenant,
	getFile: (id) =>
		Effect.zipWith(tenant.getFile(id), Clock.currentTimeMillis, (file, nowMs) =>
			file === null ? null : fileAt(file, nowMs),
		),
	keepFile: (id) =>
		Effect.zipWith(tenant.keepFile(id), Clock.currentTimeMillis, (file, nowMs) =>
			file === null ? null : fileAt(file, nowMs),
		),
	getFiles: (ids) =>
		Effect.zipWith(tenant.getFiles(ids), Clock.currentTimeMillis, (files, nowMs) =>
			files.map((file) => fileAt(file, nowMs)),
		),
})

/** Names every call for the remote client, which sends each to its object by that name. It has no store. */
const CALLS = tenantCallsWithoutAlarms(() => {
	throw new Error("A remote tenant's calls run in its object.")
})

/** The files the workspace has of those asked for, by id, in one call. */
export const readFiles = (
	tenant: TenantStub,
	ids: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, TenantFileRecord>> => {
	if (ids.length === 0) {
		return Effect.succeed(new Map())
	}
	const asked = [...new Set(ids)]
	return tenant.getFiles(asked).pipe(
		// A workspace object still on the previous release reads one file at a time.
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect)
				? Effect.map(
						Effect.forEach(asked, (id) => tenant.getFile(id), { concurrency: 8 }),
						(files) => files.flatMap((file) => (file === null ? [] : [file])),
					)
				: Effect.die(defect),
		),
		Effect.map((files) => new Map(files.map((file) => [file.id, file]))),
	)
}

/** The file, for a request that names it: from then on it no longer goes with the session it was sent in. */
export const keepFile = (tenant: TenantStub, id: string): Effect.Effect<TenantFileRecord | null> =>
	tenant.keepFile(id).pipe(
		// A workspace object still on the previous release deletes no session's images.
		Effect.catchDefect((defect) =>
			isObjectUpdating(defect) ? tenant.getFile(id) : Effect.die(defect),
		),
	)

/** The workspace's file that a request names, kept; null when it is missing, internal or expired. */
export const keepUsableFile = (
	tenant: TenantStub,
	workspaceId: string,
	id: string,
): Effect.Effect<TenantFileRecord | null> =>
	Effect.map(Effect.all([keepFile(tenant, id), Clock.currentTimeMillis]), ([file, nowMs]) =>
		file === null ||
		file.status !== "ready" ||
		file.internal ||
		file.workspace_id !== workspaceId ||
		(file.expires_at !== null && file.expires_at <= nowMs)
			? null
			: file,
	)

/** Service interface for resolving per-tenant `TenantDO` stubs and cross-workspace directory lookups. */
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
	readonly resolveArtifactWorkspace: (artifactId: string) => Effect.Effect<string>
	readonly getArtifactById: (artifactId: string) => Effect.Effect<TenantArtifactRecord | null>
	readonly getMemoryStoreById: (storeId: string) => Effect.Effect<TenantMemoryStoreRecord | null>
	readonly resolveSessionWorkspace: (sessionId: string) => Effect.Effect<string>
	/**
	 * Whether the workspace starts no new work: the operator paused it or it is being deleted. Every
	 * start of a turn, run, or machine asks this first. A failed read fails the caller, so nothing
	 * starts on an unknown answer.
	 */
	readonly workspacePaused: (workspaceId: string) => Effect.Effect<boolean>
	/**
	 * What a turn start needs from the workspace in one read: whether new work is paused and how
	 * many sessions may run at once. A failed read fails the caller, like `workspacePaused`.
	 */
	readonly workspaceAdmission: (workspaceId: string) => Effect.Effect<TenantWorkspaceAdmission>
}

/** A workspace's admission state as read on the turn path. */
export interface TenantWorkspaceAdmission {
	readonly paused: boolean
	readonly max_running_sessions: number
	readonly queue_when_full: boolean
	/** Settled turns a session keeps inline before older ones move to the archive; null keeps all. */
	readonly event_archive_after_turns: number | null
}

/** Effect service tag for accessing `TenantDO` stubs and directory lookups. */
export class TenantClient extends Context.Service<TenantClient, TenantClientService>()(
	"@checkfu/api/TenantClient",
) {}

const startsNoWork = (workspace: TenantWorkspaceRecord | null): boolean =>
	workspace !== null &&
	(workspace.paused || workspace.status === "erasing" || workspace.status === "erased")

const makeClientService = (
	stub: (tenantId: string, role: TenantRpcRole) => TenantStub,
): TenantClientService => {
	const forTenant = (tenantId: string) => stub(tenantId, "tenant")
	const directory = stub(DEFAULT_WORKSPACE_ID, "directory")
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
	return {
		forTenant,
		directory,
		workspacePaused: (workspaceId) => Effect.map(directory.getWorkspace(workspaceId), startsNoWork),
		workspaceAdmission: (workspaceId) =>
			Effect.map(directory.getWorkspace(workspaceId), (workspace) => ({
				paused: startsNoWork(workspace),
				max_running_sessions:
					workspace?.max_running_sessions ?? DEFAULT_WORKSPACE_MAX_RUNNING_SESSIONS,
				queue_when_full: workspace?.queue_when_full === true,
				event_archive_after_turns: workspace?.event_archive_after_turns ?? null,
			})),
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
		resolveArtifactWorkspace,
		getArtifactById: (artifactId) =>
			Effect.flatMap(resolveArtifactWorkspace(artifactId), (workspaceId) =>
				forTenant(workspaceId).getArtifactV2(artifactId),
			),
		getMemoryStoreById: (storeId) =>
			Effect.flatMap(resolveMemoryStoreWorkspace(storeId), (workspaceId) =>
				forTenant(workspaceId).getMemoryStoreV2(storeId),
			),
		resolveSessionWorkspace,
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
			const telemetry = yield* readTurnTelemetryReporter
			const stubs = placedStub(namespace, where)
			const run = <A, E2>(effect: Effect.Effect<A, E2, RuntimeContext>): Effect.Effect<A> =>
				orDieObjectUpdating(Effect.provideService(effect, RuntimeContext, runtime))

			const stubFor = (tenantId: string, role: TenantRpcRole): TenantStub => {
				const remote = new Proxy(CALLS, {
					get:
						(_, method: keyof TenantStub) =>
						(...args: ReadonlyArray<never>) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"TenantDO",
								method,
								Effect.suspend(() => {
									const send: (...args: ReadonlyArray<never>) => Effect.Effect<unknown> =
										stubs(tenantId)[method]
									return run(send(...args))
								}),
								role,
							),
				})
				return {
					...untilFilesExpire(remote),
					confirmBytePurge: (kind, id) =>
						remote
							.confirmBytePurge(kind, id)
							.pipe(
								Effect.catchDefect((cause) =>
									Effect.logWarning("Byte purge confirmation pending", { kind, id, cause }),
								),
							),
				}
			}

			return makeClientService(stubFor)
		}),
	)

/** Live `TenantClient` layer routing calls to `TenantDO` hosted on `TenantWorker`. */
export const TenantClientLive = makeTenantClientLayer(
	TenantDO.from(Cloudflare.Worker.ref(TenantWorker)),
)

/** Live `TenantClient` layer routing calls to a co-located `TenantDO` namespace binding. */
export const TenantClientLocalLive = makeTenantClientLayer(TenantDO)

/**
 * Wraps an in-process `(tenantId) => TenantStore` provider (e.g. `:memory:` SQLite or a
 * Durable Object's local SQLite in a fixture) as a `TenantClientService`.
 */
export const makeTenantClientFromStores = (
	getStore: (tenantId: string) => TenantStore,
): TenantClientService =>
	makeClientService((tenantId) =>
		untilFilesExpire(tenantCallsWithoutAlarms(() => getStore(tenantId))),
	)
