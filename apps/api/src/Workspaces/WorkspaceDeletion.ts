import { FileStore } from "../Files/FileStore.ts"
import { ArtifactStore } from "../Artifacts/ArtifactStore.ts"
import { SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { VaultCustodySettler } from "../Connection/VaultCustodySettler.ts"
import { InboundChannels } from "../Incoming/InboundChannels.ts"
import { lifecycleBoundary } from "../LifecycleBoundary.ts"
import { eraseMemoryVersions } from "../MemoryAccess.ts"
import type { RepoClient } from "../Repo/RepoClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { EnvironmentLayerObjects } from "../Workspace/EnvironmentLayerObjects.ts"
import type { WebhookDeliveryStore } from "../Webhooks/WebhookDeliveryStore.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import { SHARED_PHASES, SHARED_STORES } from "./SharedStoreErasure.ts"

const DELETION_PAGE_SIZE = 25
const PHASE_KIND = {
	runs: "deployment_run",
	sessions: "session",
	automations: "automation",
	run_records: "deployment_run",
} as const
const AFTER = {
	runs: "sessions",
	sessions: "automations",
	automations: "run_records",
	run_records: "memories",
} as const
const isSharedPhase = Schema.is(Schema.Literals(SHARED_PHASES))
const UNSETTLED_RUNS = ["queued", "running", "waiting"]

/** One page of a workspace deletion: what it purges and where the last page ended. */
export const WorkspaceDeletionStep = Schema.Struct({
	workspace_id: WorkspaceId,
	phase: Schema.Literals([
		"runs",
		"sessions",
		"automations",
		"run_records",
		"memories",
		"channels",
		...SHARED_PHASES,
		"vaults",
		"records",
	]),
	after: Schema.NullOr(Schema.Struct({ id: Schema.String, created_at: Schema.Int })),
	step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	/** 4 since the walk erases shared stores. A page saved with less or without one comes from a walk with fewer phases. */
	walk: Schema.optionalKey(Schema.Literals([2, 3, 4])),
})
export type WorkspaceDeletionStep = typeof WorkspaceDeletionStep.Type

export const firstWorkspaceDeletionStep = (workspaceId: WorkspaceId): WorkspaceDeletionStep => ({
	workspace_id: workspaceId,
	phase: "runs",
	after: null,
	step: 0,
	walk: 4,
})

export type WorkspaceDeletionServices =
	| FileStore
	| ArtifactStore
	| EnvironmentLayerObjects
	| TenantClient
	| SessionRunner
	| AutomationRunExecutor
	| RepoClient
	| VaultCustodySettler
	| WebhookDeliveryStore

/**
 * One workspace callback owns progress. A page handles up to 25 sessions, runs or vaults.
 * Session and run work has four concurrent calls. The workspace first takes no new session, file,
 * artifact or memory store, so none appears behind the walk. Every run is cancelled before the
 * sessions it could open are walked, and an automation's stored step outputs are sealed as they are
 * erased, so no late step writes one back. Channels and shared stores go before the vaults, whose
 * credentials end their registrations at the vendor, and the vaults wait until every channel has confirmed.
 * Seals must settle before record erasure.
 * The records phase waits for all File and Artifact owners, including pending purges, and erases the
 * setup layers of the workspace's Environments, before deleting usage, audit and every other record of the workspace. A null result means no more work is needed. Every page is safe to repeat, and each deletes only what the listing still holds, so a
 * walk that restarts from any page reaches the same end. A deleted
 * workspace is walked once more each time its delete is sent again.
 */
export const runWorkspaceDeletionStep = Effect.fnUntraced(function* (step: WorkspaceDeletionStep) {
	const tenants = yield* TenantClient
	const workspaceId = step.workspace_id
	const workspace = yield* tenants.directory.getWorkspace(workspaceId)
	const erasing = workspace?.status === "erasing"
	// A page of walk 3 or 4 is one that a new delete asked for: v0.0.9's own pages have none. Walk 4 also
	// goes over a finished deletion, for what an earlier walk left out or a late request stored behind it.
	const again =
		workspace?.status === "erased" &&
		(step.walk === 4 || (step.walk === 3 && !workspace.records_erased))
	if (!erasing && !again) {
		return null
	}
	const tenant = tenants.forTenant(workspaceId)
	const next = (phase: WorkspaceDeletionStep["phase"]): WorkspaceDeletionStep => ({
		...firstWorkspaceDeletionStep(workspaceId),
		phase,
		step: step.step + 1,
	})
	yield* lifecycleBoundary(`workspace_delete.${step.phase}`, workspaceId)
	yield* tenant.beginRecordErasure(workspaceId)
	if (step.walk !== 4) {
		// Starts over with a later step: the scheduler drops one that is behind the page it runs.
		return next("runs")
	}
	const nextPage = (
		rows: ReadonlyArray<{ readonly id: string; readonly created_at: number }>,
		after: WorkspaceDeletionStep["phase"],
	): WorkspaceDeletionStep => {
		const last = rows.at(-1)
		return rows.length === DELETION_PAGE_SIZE && last !== undefined
			? { ...step, after: { id: last.id, created_at: last.created_at }, step: step.step + 1 }
			: next(after)
	}
	if (step.phase === "memories") {
		const stores = yield* tenant.deleteMemoryStorePage(workspaceId, step.after, DELETION_PAGE_SIZE)
		yield* Effect.forEach(stores, eraseMemoryVersions, { concurrency: 4, discard: true })
		return nextPage(stores, "channels")
	}
	if (step.phase === "channels") {
		const channels = yield* InboundChannels
		const erased =
			channels === null ? 0 : yield* channels.erasePage(workspaceId, DELETION_PAGE_SIZE)
		return erased > 0 ? { ...step, step: step.step + 1 } : next(SHARED_PHASES[0] ?? "vaults")
	}
	if (isSharedPhase(step.phase)) {
		const page = yield* SHARED_STORES[step.phase](workspaceId, step.after)
		return page === null
			? next(SHARED_PHASES[SHARED_PHASES.indexOf(step.phase) + 1] ?? "vaults")
			: { ...step, after: page.after, step: step.step + 1 }
	}
	if (step.phase !== "vaults" && step.phase !== "records") {
		const rows = yield* tenant.pageListingRows(
			{
				kind: PHASE_KIND[step.phase],
				workspace_id: workspaceId,
				agent_id: null,
				order: "asc",
				include_archived: true,
				...(step.phase === "runs" ? { run_statuses: UNSETTLED_RUNS } : {}),
			},
			step.after ?? undefined,
			DELETION_PAGE_SIZE,
		)
		if (step.phase === "sessions") {
			const runner = yield* SessionRunner
			yield* Effect.forEach(
				rows,
				(row) => runner.deleteSession(SessionId.make(row.id), workspaceId),
				{ concurrency: 4, discard: true },
			)
		} else {
			const executor = yield* AutomationRunExecutor
			const visit = {
				runs: executor.requestCancel,
				automations: (id: string) => executor.eraseAutomation(id, workspaceId),
				run_records: executor.eraseRun,
			}[step.phase]
			yield* Effect.forEach(rows, (row) => visit(row.id), { concurrency: 4, discard: true })
		}
		return nextPage(rows, AFTER[step.phase])
	}
	if (step.phase === "vaults") {
		const settler = yield* VaultCustodySettler
		const page = yield* tenant.listVaults({
			workspace_id: workspaceId,
			include_archived: true,
			order: "asc",
			limit: DELETION_PAGE_SIZE,
		})
		for (const vault of page.data) {
			yield* tenant.deleteVault({ id: vault.id, workspace_id: workspaceId })
		}
		if (page.data.length > 0) {
			return { ...step, step: step.step + 1 }
		}
		for (const vault of yield* tenant.listPendingVaultSeals()) {
			if (!(yield* settler.settleSeal(tenant, vault.id))) {
				return yield* Effect.die(new Error(`Vault ${vault.id} secrets are not erased yet.`))
			}
		}
		return next("records")
	}
	// Persisted callbacks can already be at records when a Worker upgrades.
	const pending = yield* tenant.pendingSessionCleanup(workspaceId)
	if (pending.length > 0) {
		const runner = yield* SessionRunner
		yield* Effect.forEach(
			pending,
			(id) =>
				Effect.gen(function* () {
					if (!(yield* runner.finishDeletion(SessionId.make(id)))) {
						return yield* Effect.die(new Error("Session cleanup pending"))
					}
					yield* tenant.confirmSessionCleanup(workspaceId, id)
				}),
			{ concurrency: 4, discard: true },
		)
		return next("records")
	}
	const bytes = yield* tenant.eraseWorkspaceBytePage(workspaceId)
	if (bytes.length > 0) {
		const files = yield* FileStore
		const artifacts = yield* ArtifactStore
		yield* Effect.forEach(
			bytes,
			({ kind, id }) =>
				Effect.gen(function* () {
					if (kind === "file") {
						yield* Effect.orDie(files.purge(id))
					} else {
						yield* Effect.orDie(artifacts.purge(id))
					}
					yield* tenant.confirmBytePurge(kind, id)
				}),
			{ concurrency: 4, discard: true },
		)
		return next("records")
	}
	// A rebuild still running can store a layer behind this walk. The bucket expires that one.
	const environments = yield* tenant.pageEnvironmentIds(workspaceId, step.after, DELETION_PAGE_SIZE)
	const layers = yield* EnvironmentLayerObjects
	yield* Effect.forEach(environments, ({ id }) => layers.erase(id), {
		concurrency: 4,
		discard: true,
	})
	const last = environments.at(-1)
	if (environments.length === DELETION_PAGE_SIZE && last !== undefined) {
		return { ...step, after: last, step: step.step + 1 }
	}
	yield* tenant.eraseWorkspaceRecords(workspaceId)
	yield* lifecycleBoundary("workspace_delete.directory", workspaceId)
	yield* tenants.directory.completeWorkspaceErasure(workspaceId, { recordsErased: true })
	return null
})

/** Carries a workspace deletion to its end across restarts. Without one, the request walks every page itself. */
export class WorkspaceDeletionContinuation extends Context.Service<
	WorkspaceDeletionContinuation,
	{ readonly start: (step: WorkspaceDeletionStep) => Effect.Effect<void> }
>()("@checkfu/api/WorkspaceDeletionContinuation") {}

export const deleteWorkspaceInline = (first: WorkspaceDeletionStep) =>
	Effect.gen(function* () {
		let step: WorkspaceDeletionStep | null = first
		while (step !== null) {
			step = yield* runWorkspaceDeletionStep(step)
		}
	})

/**
 * Runs one page of a workspace deletion with the request's services, for the object that carries
 * the deletion. The object is built before those services are, so it reaches them through this.
 */
export class WorkspaceDeletionDriver extends Context.Service<
	WorkspaceDeletionDriver,
	{ readonly step: (step: WorkspaceDeletionStep) => Effect.Effect<WorkspaceDeletionStep | null> }
>()("@checkfu/api/WorkspaceDeletionDriver") {}
