import { sessionDepCacheKey } from "../Repo/RepoStore.ts"

export interface ErasureSessionTarget {
	readonly sessionId: string
	readonly lineageId: string
	readonly refName: string
	readonly harnessHomeRef: string
}

export interface DurableErasureTargets {
	readonly tenantId: string
	readonly sessions: ReadonlyArray<ErasureSessionTarget>
	readonly automationIds: ReadonlyArray<string>
	readonly automationRunIds: ReadonlyArray<string>
}

export interface DurableErasurePorts {
	readonly eraseSessionDO: (sessionId: string) => Promise<void>
	readonly eraseAutomationDO: (automationId: string) => Promise<void>
	readonly eraseAutomationRunDO: (runId: string) => Promise<void>
	readonly deleteRepoRefsAndGc: (
		lineageId: string,
		refs: ReadonlyArray<string>,
	) => Promise<{ readonly deletedBlobs: number }>
	readonly deleteR2Keys: (keys: ReadonlyArray<string>) => Promise<void>
	readonly deleteR2Prefix: (prefix: string) => Promise<number>
	readonly deleteSessionIndex: (sessionId: string) => Promise<void>
	readonly recordProgress?: (progress: ErasureProgress) => Promise<void>
}

export interface ErasureProgress {
	readonly erasedSessions: ReadonlyArray<string>
	readonly erasedAutomations: ReadonlyArray<string>
	readonly erasedRuns: ReadonlyArray<string>
	readonly gcLineages: ReadonlyArray<string>
	readonly deletedDepCacheKeys: ReadonlyArray<string>
	readonly deletedSpilloverObjects: number
	readonly deletedRepoBlobs: number
}

/**
 * Durable, idempotent erasure orchestrator (PR 1.5 & PR 2.3):
 * Deletes SessionDOs, AutomationDOs, AutomationRunDOs, RepoLineageDO session refs + harness-home
 * refs (triggering single-DO reachability GC so surviving forks never lose shared blobs),
 * per-session R2 dependency cache archives, and session spillover objects.
 */
export const runDurableErasure = async (
	targets: DurableErasureTargets,
	ports: DurableErasurePorts,
	resumeFrom?: ErasureProgress,
): Promise<ErasureProgress> => {
	const erasedSessions = new Set(resumeFrom?.erasedSessions ?? [])
	const erasedAutomations = new Set(resumeFrom?.erasedAutomations ?? [])
	const erasedRuns = new Set(resumeFrom?.erasedRuns ?? [])
	const gcLineages = new Set(resumeFrom?.gcLineages ?? [])
	const deletedDepCacheKeys = new Set(resumeFrom?.deletedDepCacheKeys ?? [])
	let deletedSpilloverObjects = resumeFrom?.deletedSpilloverObjects ?? 0
	let deletedRepoBlobs = resumeFrom?.deletedRepoBlobs ?? 0

	const snapshot = (): ErasureProgress => ({
		erasedSessions: [...erasedSessions],
		erasedAutomations: [...erasedAutomations],
		erasedRuns: [...erasedRuns],
		gcLineages: [...gcLineages],
		deletedDepCacheKeys: [...deletedDepCacheKeys],
		deletedSpilloverObjects,
		deletedRepoBlobs,
	})

	// 1. Group session refs + harness-home refs by RepoLineageDO and delete + GC cleanly.
	const refsByLineage = new Map<string, Set<string>>()
	for (const session of targets.sessions) {
		const set = refsByLineage.get(session.lineageId) ?? new Set<string>()
		set.add(session.refName)
		set.add(session.harnessHomeRef)
		refsByLineage.set(session.lineageId, set)
	}
	for (const [lineageId, refs] of refsByLineage) {
		if (gcLineages.has(lineageId)) {
			continue
		}
		const gc = await ports.deleteRepoRefsAndGc(lineageId, [...refs])
		deletedRepoBlobs += gc.deletedBlobs
		gcLineages.add(lineageId)
		await ports.recordProgress?.(snapshot())
	}

	// 2. Delete per-session R2 dep cache archives & spillover objects, then erase SessionDO & index.
	for (const session of targets.sessions) {
		const depKey = sessionDepCacheKey(targets.tenantId, session.sessionId)
		if (!deletedDepCacheKeys.has(depKey)) {
			await ports.deleteR2Keys([depKey])
			deletedDepCacheKeys.add(depKey)
			deletedSpilloverObjects += await ports.deleteR2Prefix(
				`session-spillover/${targets.tenantId}/${session.sessionId}/`,
			)
			await ports.recordProgress?.(snapshot())
		}
		if (!erasedSessions.has(session.sessionId)) {
			await ports.eraseSessionDO(session.sessionId)
			await ports.deleteSessionIndex(session.sessionId)
			erasedSessions.add(session.sessionId)
			await ports.recordProgress?.(snapshot())
		}
	}

	// 3. Erase AutomationRunDOs and AutomationDOs.
	for (const runId of targets.automationRunIds) {
		if (erasedRuns.has(runId)) {
			continue
		}
		await ports.eraseAutomationRunDO(runId)
		erasedRuns.add(runId)
		await ports.recordProgress?.(snapshot())
	}
	for (const automationId of targets.automationIds) {
		if (erasedAutomations.has(automationId)) {
			continue
		}
		await ports.eraseAutomationDO(automationId)
		erasedAutomations.add(automationId)
		await ports.recordProgress?.(snapshot())
	}

	return snapshot()
}
