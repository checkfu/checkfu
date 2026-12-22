import { FileStore } from "../Files/FileStore.ts"
import { ArtifactStore } from "../Artifacts/ArtifactStore.ts"
import { SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { VaultCustodySettler } from "../Connection/VaultCustodySettler.ts"
import { lifecycleBoundary } from "../LifecycleBoundary.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"

const DELETION_PAGE_SIZE = 25
const UNSETTLED_RUNS = ["queued", "running", "waiting"]

/** One page of a workspace deletion: what it purges and where the last page ended. */
export const WorkspaceDeletionStep = Schema.Struct({
	workspace_id: WorkspaceId,
	phase: Schema.Literals(["sessions", "runs", "vaults", "records"]),
	after: Schema.NullOr(Schema.Struct({ id: Schema.String, created_at: Schema.Int })),
	step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type WorkspaceDeletionStep = typeof WorkspaceDeletionStep.Type

export const firstWorkspaceDeletionStep = (workspaceId: WorkspaceId): WorkspaceDeletionStep => ({
	workspace_id: workspaceId,
	phase: "sessions",
	after: null,
	step: 0,
})

export type WorkspaceDeletionServices =
	| FileStore
	| ArtifactStore
	| TenantClient
	| SessionRunner
	| AutomationRunExecutor
	| VaultCustodySettler

/**
 * One workspace callback owns progress. A page handles up to 25 sessions, runs or vaults.
 * Session and run work has four concurrent calls. Seals must settle before record erasure.
 * The records phase waits for all File and Artifact owners, including pending purges, before
 * deleting usage and audit records. A null result means no more work is needed. Every page is safe to repeat, and each deletes only what the listing still holds, so a
 * walk that restarts from any page reaches the same end.
 */
export const runWorkspaceDeletionStep = Effect.fnUntraced(function* (step: WorkspaceDeletionStep) {
	const tenants = yield* TenantClient
	const workspaceId = step.workspace_id
	const workspace = yield* tenants.directory.getWorkspace(workspaceId)
	if (workspace === null || workspace.status !== "erasing") {
		return null
	}
	const tenant = tenants.forTenant(workspaceId)
	const next = (phase: WorkspaceDeletionStep["phase"]): WorkspaceDeletionStep => ({
		workspace_id: workspaceId,
		phase,
		after: null,
		step: step.step + 1,
	})
	yield* lifecycleBoundary(`workspace_delete.${step.phase}`, workspaceId)
	if (step.phase === "sessions" || step.phase === "runs") {
		const rows = yield* tenant.pageListingRows(
			{
				kind: step.phase === "sessions" ? "session" : "deployment_run",
				workspace_id: workspaceId,
				agent_id: null,
				order: "asc",
				include_archived: true,
				...(step.phase === "sessions" ? {} : { run_statuses: UNSETTLED_RUNS }),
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
			yield* Effect.forEach(rows, (row) => executor.requestCancel(row.id), {
				concurrency: 4,
				discard: true,
			})
		}
		const last = rows.at(-1)
		if (rows.length === DELETION_PAGE_SIZE && last !== undefined) {
			return { ...step, after: { id: last.id, created_at: last.created_at }, step: step.step + 1 }
		}
		return next(step.phase === "sessions" ? "runs" : "vaults")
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
	yield* tenant.deleteUsageLedgerRowsByWorkspace(workspaceId)
	yield* tenant.deleteAuditChainRowsByWorkspace(workspaceId)
	yield* lifecycleBoundary("workspace_delete.directory", workspaceId)
	yield* tenants.directory.completeWorkspaceErasure(workspaceId)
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
