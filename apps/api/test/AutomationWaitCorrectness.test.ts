import { DatabaseSync } from "node:sqlite"
import { AutomationId, SessionInputsUnresolved, automationRunId } from "@checkfu/domain/Automation"
import { Harness } from "@checkfu/domain/Session"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { describe, expect, it } from "vitest"
import { SessionEventBusLive } from "../src/Session/SessionEventBus.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../src/Session/SessionState.ts"
import type { DoSql, SqlBinding, SqlRow } from "../src/Sqlite/SqlStorage.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import type { AutomationClientService } from "../src/Workflow/AutomationClient.ts"
import {
	RUN_RECOVERY_JOB_ID,
	WAIT_TIMEOUT_JOB_KIND,
	makeAutomationRunObjectController,
} from "../src/Workflow/AutomationRun.do.ts"
import type {
	AutomationRunDriverService,
	AutomationRunObjectController,
} from "../src/Workflow/AutomationRun.do.ts"
import {
	AutomationRunExecutorLive,
	parseRunOutcome,
	parseRunPosition,
	parseRunProgress,
} from "../src/Workflow/AutomationRunExecutor.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import { makeAutomationStore } from "../src/Workflow/AutomationStore.ts"
import type { AutomationStore } from "../src/Workflow/AutomationStore.ts"

const WORKSPACE_ID = WorkspaceId.make("ws_wait_correctness")

const wrapNodeSqlite = (db: DatabaseSync): DoSql => ({
	exec: (query: string, ...bindings: ReadonlyArray<SqlBinding>): Iterable<SqlRow> => {
		const stmt = db.prepare(query)
		if (stmt.columns().length > 0) {
			return stmt.all(...bindings) as ReadonlyArray<SqlRow>
		}
		stmt.run(...bindings)
		return []
	},
	transaction: <A>(fn: () => A): A => {
		db.exec("BEGIN IMMEDIATE")
		try {
			const out = fn()
			db.exec("COMMIT")
			return out
		} catch (error) {
			db.exec("ROLLBACK")
			throw error
		}
	},
})

const makeVirtualClock = (readNow: () => number, realClock: Clock.Clock): Clock.Clock => ({
	currentTimeMillisUnsafe: () => readNow(),
	currentTimeMillis: Effect.sync(readNow),
	currentTimeNanosUnsafe: () => BigInt(readNow()) * 1_000_000n,
	currentTimeNanos: Effect.sync(() => BigInt(readNow()) * 1_000_000n),
	monotonicTimeNanosUnsafe: () => realClock.monotonicTimeNanosUnsafe(),
	monotonicTimeNanos: realClock.monotonicTimeNanos,
	sleep: (duration) => realClock.sleep(duration),
})

const withVirtualClock = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	readNow: () => number,
): Effect.Effect<A, E, R> =>
	Effect.clockWith((realClock) =>
		Effect.provideService(effect, Clock.Clock, makeVirtualClock(readNow, realClock)),
	)

const waitUntil = (check: () => boolean, label: string, timeoutMs = 2000): Effect.Effect<void> =>
	Effect.gen(function* () {
		const attempts = Math.max(1, Math.ceil(timeoutMs / 10))
		for (let i = 0; i < attempts; i += 1) {
			if (check()) {
				return
			}
			yield* Effect.sleep("10 millis")
		}
		throw new Error(`Timed out waiting for: ${label}`)
	})

const noopHarness: Harness["Service"] = {
	runTurn: () => Effect.die(new Error("Unexpected harness turn in automation wait test")),
	interrupt: () => Effect.void,
	storeRepositoryToken: () => Effect.void,
	discardWorkspace: () => Effect.void,
	eraseSession: () => Effect.void,
}

interface SharedRunEntry {
	readonly db: DatabaseSync
	readonly controller: AutomationRunObjectController
	readonly scheduledAlarmAt: () => number | null
	readonly listAlarmJobs: () => ReadonlyArray<{
		readonly job_id: string
		readonly kind: string
		readonly due_at: number
	}>
}

const makeSharedAutomationCluster = (readNow: () => number) => {
	const autoDbs = new Map<string, DatabaseSync>()
	const autoStores = new Map<string, AutomationStore>()
	const runEntries = new Map<string, SharedRunEntry>()
	let activeDriver: AutomationRunDriverService | undefined

	const getAutomationStore = (automationId: string): AutomationStore => {
		let store = autoStores.get(automationId)
		if (store === undefined) {
			const db = new DatabaseSync(":memory:")
			autoDbs.set(automationId, db)
			store = makeAutomationStore(wrapNodeSqlite(db), readNow)
			autoStores.set(automationId, store)
		}
		return store
	}

	const getRunEntry = (runId: string): SharedRunEntry => {
		let entry = runEntries.get(runId)
		if (entry === undefined) {
			const db = new DatabaseSync(":memory:")
			const sql = wrapNodeSqlite(db)
			let scheduledAt: number | null = null
			const controller = makeAutomationRunObjectController({
				sql,
				now: readNow,
				alarmPlatform: {
					setAlarm: (atMs) => {
						scheduledAt = atMs
					},
					deleteAlarm: () => {
						scheduledAt = null
					},
				},
				driver: {
					resumeAfterWait: (input) =>
						activeDriver === undefined ? Effect.void : activeDriver.resumeAfterWait(input),
					resumeInterruptedRun: (input) =>
						activeDriver?.resumeInterruptedRun === undefined
							? Effect.void
							: activeDriver.resumeInterruptedRun(input),
				},
				runEffect: <A>(effect: Effect.Effect<A>) =>
					Effect.runPromise(withVirtualClock(effect, readNow)),
			})
			entry = {
				db,
				controller,
				scheduledAlarmAt: () => scheduledAt,
				listAlarmJobs: () =>
					db
						.prepare("SELECT job_id, kind, due_at FROM alarm_jobs ORDER BY due_at ASC")
						.all()
						.map((row) => ({
							job_id: String(row["job_id"]),
							kind: String(row["kind"]),
							due_at: Number(row["due_at"]),
						})),
			}
			runEntries.set(runId, entry)
		}
		return entry
	}

	const client: AutomationClientService = {
		forAutomation: (automationId) => {
			const s = () => getAutomationStore(automationId)
			return {
				upsertConfig: (input) => Effect.sync(() => s().upsertConfig(input)),
				getConfig: () => Effect.sync(() => s().getConfig()),
				armNextSchedule: () => Effect.void,
				armMcpEventRecovery: () => Effect.void,
				armPolling: () => Effect.void,
				claimScheduledSlot: (input) => Effect.sync(() => s().claimScheduledSlot(input)),
				getPollingCursor: (cursorKey) => Effect.sync(() => s().getPollingCursor(cursorKey)),
				setPollingCursor: (cursorKey, cursorValue) =>
					Effect.sync(() => s().setPollingCursor(cursorKey, cursorValue)),
				admitRun: (input) => Effect.sync(() => s().admitRun(input)),
				releaseRun: (runId, status) => Effect.sync(() => s().releaseRun(runId, status)),
				resolveOrBindReusableSession: (reuseKey, candidateSessionId) =>
					Effect.sync(() => s().resolveOrBindReusableSession(reuseKey, () => candidateSessionId)),
				getDetails: () => Effect.sync(() => s().getDetails()),
				patchDetails: (patch) => Effect.sync(() => s().patchDetails(patch)),
				recordVersion: (input) => Effect.sync(() => s().recordVersion(input)),
				getVersion: (version) => Effect.sync(() => s().getVersion(version)),
				listVersions: (limit) => Effect.sync(() => s().listVersions(limit)),
				getDraft: () => Effect.sync(() => s().getDraft()),
				saveDraft: (baseVersion, definitionJson) =>
					Effect.sync(() => s().saveDraft(baseVersion, definitionJson)),
				discardDraft: () => Effect.sync(() => s().discardDraft()),
				getStateValues: () => Effect.sync(() => s().getStateValues()),
				setStateValue: (key, valueJson) => Effect.sync(() => s().setStateValue(key, valueJson)),
				resetStateValues: () => Effect.sync(() => s().resetStateValues()),
				getSamplePin: () => Effect.sync(() => s().getSamplePin()),
				setSamplePin: (sampleJson) => Effect.sync(() => s().setSamplePin(sampleJson)),
				getDecisionFeedback: (decisionKey) =>
					Effect.sync(() => s().getDecisionFeedback(decisionKey)),
				setDecisionFeedback: (decisionKey, labelsJson) =>
					Effect.sync(() => s().setDecisionFeedback(decisionKey, labelsJson)),
				eraseDecisionFeedback: () => Effect.sync(() => s().eraseDecisionFeedback()),
				getSessionCursor: (cursorKey) => Effect.sync(() => s().getSessionCursor(cursorKey)),
				setSessionCursor: (cursorKey, cursorJson) =>
					Effect.sync(() => s().setSessionCursor(cursorKey, cursorJson)),
				recordMcpEventFiring: (input) => Effect.sync(() => s().recordMcpEventFiring(input)),
				redactMcpEventFiring: (firingId) => Effect.sync(() => s().redactMcpEventFiring(firingId)),
				eraseMcpEventFiring: (firingId) => Effect.sync(() => s().eraseMcpEventFiring(firingId)),
				listMcpEventFirings: (subscriptionId, limit) =>
					Effect.sync(() => s().listMcpEventFirings(subscriptionId, limit)),
				erase: () => Effect.sync(() => s().eraseAll()),
			}
		},
		forRun: (runId) => getRunEntry(runId).controller,
	}

	const setDriver = (driver: AutomationRunDriverService | undefined) => {
		activeDriver = driver
	}

	const close = () => {
		for (const db of autoDbs.values()) {
			db.close()
		}
		for (const entry of runEntries.values()) {
			entry.db.close()
		}
		autoDbs.clear()
		autoStores.clear()
		runEntries.clear()
	}

	return {
		client,
		layer: Layer.succeed(AutomationClient, client),
		getAutomationStore,
		getRunEntry,
		setDriver,
		close,
	}
}

const makeIsolatedExecutor = (
	automationClientLayer: Layer.Layer<AutomationClient>,
	readNow: () => number,
	/** a harness that runs agent steps' turns; their sessions are then opened directly */
	harness?: Harness["Service"],
) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const tenantMem = makeTenantClientMemory(readNow)
		const sessionMem = makeSessionClientMemory(readNow)
		const sessionRunnerLayer = SessionRunnerLive.pipe(
			Layer.provide([
				sessionMem.layer,
				tenantMem.layer,
				SessionEventBusLive,
				Layer.succeed(Harness, harness ?? noopHarness),
			]),
		)
		const executorLayer = AutomationRunExecutorLive.pipe(
			Layer.provide([
				automationClientLayer,
				tenantMem.layer,
				sessionMem.layer,
				sessionRunnerLayer,
				...(harness === undefined ? [SessionInputsUnresolved] : []),
				SecureRandom.layerWebCrypto,
			]),
		)
		const services = yield* Layer.buildWithScope(executorLayer, scope)
		const executor = yield* AutomationRunExecutor.pipe(Effect.provide(services))
		const close = () =>
			Scope.close(scope, Exit.void).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						tenantMem.close()
						sessionMem.close()
					}),
				),
			)
		return { executor, close, tenantMem }
	})

const registerAutomation = (
	store: AutomationStore,
	automationId: AutomationId,
	name: string,
	graph: AutomationGraph,
) => {
	store.upsertConfig({
		automationId,
		tenantId: WORKSPACE_ID,
		name,
		status: "active",
		graphJson: JSON.stringify(graph),
		maxConcurrency: 4,
	})
	store.patchDetails({ revision: 1 })
}

describe("Automation waits and alarm re-drive correctness", () => {
	it("completes a ten-minute delay via AutomationRunDO alarm with zero incoming requests", async () => {
		let clockMs = 1_700_000_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_ten_min_delay")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Ten minute delay", {
			start: "hold",
			nodes: {
				hold: { type: "wait", for: 600, then: { out: "done" } },
				done: { type: "end", result: "after-ten-minutes" },
			},
		})

		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const isoA = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						const started = yield* isoA.executor.startRun({
							automation_id: automationId,
							workspace_id: WORKSPACE_ID,
							trigger_type: "manual",
						})
						expect(started.status).toBe("started")
						if (started.status !== "started") {
							throw new Error("Expected delay run to start")
						}
						const runEntry = cluster.getRunEntry(started.run_id)
						yield* waitUntil(() => {
							const pos = parseRunPosition(runEntry.controller.store.getDetails().position_json)
							return (
								runEntry.controller.store.getRun()?.status === "waiting" &&
								pos.active_wait?.kind === "delay"
							)
						}, "run to enter delay wait")

						// Recovery alarm is cancelled while waiting; delay alarm is armed at t0 + 600_000.
						expect(runEntry.scheduledAlarmAt()).toBe(clockMs + 600_000)
						expect(runEntry.listAlarmJobs()).toEqual([
							{
								job_id: "wait:hold",
								kind: WAIT_TIMEOUT_JOB_KIND,
								due_at: clockMs + 600_000,
							},
						])

						// Evict Isolate A completely and mount cold Isolate B as the AutomationRunDriver.
						// ZERO incoming HTTP requests and ZERO resolveWait calls occur!
						yield* isoA.close()
						const isoB = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						cluster.setDriver(isoB.executor)
						try {
							clockMs += 600_000
							yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))

							yield* waitUntil(
								() => runEntry.controller.store.getRun()?.status === "completed",
								"AutomationRunDO alarm to re-drive and complete run after 10-minute delay",
							)

							const meta = runEntry.controller.store.getRun()
							expect(meta?.status).toBe("completed")
							const outcome = parseRunOutcome(meta?.outputsJson ?? "")
							expect(outcome?.public_status).toBe("succeeded")
							expect(outcome?.result).toBe("after-ten-minutes")
							expect(runEntry.listAlarmJobs()).toEqual([])
							expect(runEntry.scheduledAlarmAt()).toBeNull()
						} finally {
							cluster.setDriver(undefined)
							yield* isoB.close()
						}
					}),
					() => clockMs,
				),
			)
		} finally {
			cluster.close()
		}
	})

	it(
		"resolves a wait cross-isolate through AutomationRunDO, cancels its timeout alarm, and prevents double-settle",
		{ timeout: 15_000 },
		async () => {
			let clockMs = 1_700_001_000_000
			const cluster = makeSharedAutomationCluster(() => clockMs)
			const automationId = AutomationId.make("auto_cross_isolate_approve")
			registerAutomation(
				cluster.getAutomationStore(automationId),
				automationId,
				"Cross-isolate approval",
				{
					start: "review",
					nodes: {
						review: {
							type: "approve",
							message: "Approve deployment?",
							timeout: 1,
							then: { approved: "yes", declined: "no", timed_out: "late" },
						},
						yes: { type: "end", result: "approved-path" },
						no: { type: "end", result: "declined-path" },
						late: { type: "end", result: "timed-out-path" },
					},
				},
			)

			try {
				await Effect.runPromise(
					withVirtualClock(
						Effect.gen(function* () {
							const isoA = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
							const isoB = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
							cluster.setDriver(isoB.executor)
							try {
								const started = yield* isoA.executor.startRun({
									automation_id: automationId,
									workspace_id: WORKSPACE_ID,
									trigger_type: "manual",
								})
								expect(started.status).toBe("started")
								if (started.status !== "started") {
									throw new Error("Expected approval run to start")
								}
								const runEntry = cluster.getRunEntry(started.run_id)
								yield* waitUntil(() => {
									const pos = parseRunPosition(runEntry.controller.store.getDetails().position_json)
									return (
										runEntry.controller.store.getRun()?.status === "waiting" &&
										pos.active_wait?.wait_id === "review"
									)
								}, "Isolate A to park at review approval wait")

								expect(runEntry.listAlarmJobs().some((j) => j.job_id === "wait:review")).toBe(true)

								// Isolate B resolves the wait through AutomationRunDO while Isolate A stays alive.
								const firstResolve = yield* isoB.executor.resolveWait({
									run_id: started.run_id,
									wait_id: "review",
									payload: { resolution: "approved" },
								})
								expect(firstResolve).toEqual({ resolved: true })

								// Timeout alarm must be cancelled immediately.
								expect(runEntry.listAlarmJobs().some((j) => j.job_id === "wait:review")).toBe(false)

								// Second resolveWait must lose and never re-run.
								const secondResolve = yield* isoB.executor.resolveWait({
									run_id: started.run_id,
									wait_id: "review",
									payload: { resolution: "declined" },
								})
								expect(secondResolve).toEqual({ resolved: false })

								yield* waitUntil(
									() => runEntry.controller.store.getRun()?.status === "completed",
									"Isolate B to finish approved run",
								)

								const settledMeta = runEntry.controller.store.getRun()
								const settledDetails = runEntry.controller.store.getDetails()
								expect(parseRunOutcome(settledMeta?.outputsJson ?? "")).toMatchObject({
									public_status: "succeeded",
									result: "approved-path",
								})
								expect(parseRunPosition(settledDetails.position_json).active_wait).toBeNull()
								expect(parseRunProgress(settledDetails.progress_json).steps).toMatchObject([
									{ node: "review", type: "approve", exit: "approved" },
									{ node: "yes", type: "end" },
								])

								// Wait past the original 1s timeout while Isolate A is still alive AND fire DO alarm:
								// neither Isolate A nor any late alarm may overwrite position_json or double-settle!
								yield* Effect.sleep("1200 millis")
								clockMs += 120_000
								yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))

								expect(runEntry.controller.store.getRun()?.status).toBe("completed")
								expect(
									parseRunOutcome(runEntry.controller.store.getRun()?.outputsJson ?? "")?.result,
								).toBe("approved-path")
								expect(runEntry.controller.store.getDetails().position_json).toBe(
									settledDetails.position_json,
								)
							} finally {
								cluster.setDriver(undefined)
								yield* isoA.close()
								yield* isoB.close()
							}
						}),
						() => clockMs,
					),
				)
			} finally {
				cluster.close()
			}
		},
	)

	it("resumes parent run across isolates when a child automation wait resolves on Isolate B", async () => {
		const clockMs = 1_700_002_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const childAutoId = AutomationId.make("auto_child_wait")
		const parentAutoId = AutomationId.make("auto_parent_child_wait")

		registerAutomation(cluster.getAutomationStore(childAutoId), childAutoId, "Child wait", {
			start: "approve_child",
			nodes: {
				approve_child: {
					type: "approve",
					message: "Approve child?",
					timeout: 60,
					then: { approved: "done", declined: null, timed_out: null },
				},
				done: { type: "end", result: "child-approved" },
			},
		})
		registerAutomation(cluster.getAutomationStore(parentAutoId), parentAutoId, "Parent child run", {
			start: "sub",
			nodes: {
				sub: {
					type: "run",
					automation_id: childAutoId,
					timeout: 300,
					then: { out: "finish", error: "err" },
				},
				finish: { type: "end", result: "parent-got:{{nodes.sub.output.result}}" },
				err: { type: "end", result: "parent-error" },
			},
		})

		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const isoA = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						const isoB = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						cluster.setDriver(isoB.executor)
						try {
							const started = yield* isoA.executor.startRun({
								automation_id: parentAutoId,
								workspace_id: WORKSPACE_ID,
								trigger_type: "manual",
							})
							expect(started.status).toBe("started")
							if (started.status !== "started") {
								throw new Error("Expected parent run to start")
							}
							const childRunId = automationRunId(childAutoId, 1)
							const parentEntry = cluster.getRunEntry(started.run_id)
							const childEntry = cluster.getRunEntry(childRunId)

							yield* waitUntil(
								() => childEntry.controller.store.getRun()?.status === "waiting",
								"child run to enter approval wait",
							)

							// Parent is durably parked with a child timeout alarm (no recovery strikes while waiting).
							expect(parentEntry.controller.store.getRun()?.status).toBe("waiting")
							expect(parentEntry.listAlarmJobs().some((j) => j.job_id === "wait:sub")).toBe(true)

							// Resolve child wait on Isolate B (different isolate from Isolate A).
							const resolved = yield* isoB.executor.resolveWait({
								run_id: childRunId,
								wait_id: "approve_child",
								payload: { resolution: "approved" },
							})
							expect(resolved).toEqual({ resolved: true })

							yield* waitUntil(
								() => parentEntry.controller.store.getRun()?.status === "completed",
								"parent run to resume and complete after cross-isolate child wait resolution",
							)

							expect(
								parseRunOutcome(parentEntry.controller.store.getRun()?.outputsJson ?? ""),
							).toMatchObject({
								public_status: "succeeded",
								result: "parent-got:child-approved",
							})
							expect(parentEntry.listAlarmJobs()).toEqual([])
						} finally {
							cluster.setDriver(undefined)
							yield* isoA.close()
							yield* isoB.close()
						}
					}),
					() => clockMs,
				),
			)
		} finally {
			cluster.close()
		}
	})

	it("resumes parent inline parallel fork across isolates when a branch wait resolves on Isolate B", async () => {
		const clockMs = 1_700_003_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const autoId = AutomationId.make("auto_inline_parallel_wait")

		registerAutomation(cluster.getAutomationStore(autoId), autoId, "Inline parallel wait", {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: {
						perform: { type: "inline", start: "approve_branch" },
						control: { type: "inline", start: "control_end" },
					},
					then: { out: "joined", error: "err" },
				},
				approve_branch: {
					type: "approve",
					message: "Approve inline branch?",
					timeout: 60,
					then: { approved: "perform_end", declined: null, timed_out: null },
				},
				perform_end: { type: "end", result: "branch-approved" },
				control_end: { type: "end", result: "control-ok" },
				joined: {
					type: "end",
					result: "{{nodes.fork.output.perform.result}} / {{nodes.fork.output.control.result}}",
				},
				err: { type: "end", result: "fork-error" },
			},
		})

		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const isoA = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						const isoB = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						cluster.setDriver(isoB.executor)
						try {
							const started = yield* isoA.executor.startRun({
								automation_id: autoId,
								workspace_id: WORKSPACE_ID,
								trigger_type: "manual",
							})
							expect(started.status).toBe("started")
							if (started.status !== "started") {
								throw new Error("Expected parallel run to start")
							}
							const parentEntry = cluster.getRunEntry(started.run_id)
							let waitingBranchId: string | undefined

							yield* waitUntil(() => {
								const pos = parseRunPosition(
									parentEntry.controller.store.getDetails().position_json,
								)
								for (const branchId of pos.branch_ids ?? []) {
									const branchEntry = cluster.getRunEntry(branchId)
									const bPos = parseRunPosition(
										branchEntry.controller.store.getDetails().position_json,
									)
									if (
										branchEntry.controller.store.getRun()?.status === "waiting" &&
										bPos.active_wait?.node === "approve_branch"
									) {
										waitingBranchId = branchId
										return true
									}
								}
								return false
							}, "inline branch to enter approval wait")

							if (waitingBranchId === undefined) {
								throw new Error("Expected waiting inline branch id")
							}

							// Resolve inline branch wait on Isolate B.
							const resolved = yield* isoB.executor.resolveWait({
								run_id: waitingBranchId,
								wait_id: "approve_branch",
								payload: { resolution: "approved" },
							})
							expect(resolved).toEqual({ resolved: true })

							yield* waitUntil(
								() => parentEntry.controller.store.getRun()?.status === "completed",
								"parent parallel run to resume and complete after cross-isolate branch wait resolution",
							)

							expect(
								parseRunOutcome(parentEntry.controller.store.getRun()?.outputsJson ?? ""),
							).toMatchObject({
								public_status: "succeeded",
								result: "branch-approved / control-ok",
							})
							expect(
								parseRunProgress(parentEntry.controller.store.getDetails().progress_json)
									.branch_steps?.[waitingBranchId],
							).toMatchObject([
								{ node: "approve_branch", type: "approve", exit: "approved" },
								{ node: "perform_end", type: "end" },
							])
						} finally {
							cluster.setDriver(undefined)
							yield* isoA.close()
							yield* isoB.close()
						}
					}),
					() => clockMs,
				),
			)
		} finally {
			cluster.close()
		}
	})

	it("re-drives an unresumed wait via RUN_RECOVERY_JOB_KIND if the initial timeout driver fails", async () => {
		let clockMs = 1_700_004_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_recovery_redrive")
		registerAutomation(
			cluster.getAutomationStore(automationId),
			automationId,
			"Recovery re-drive",
			{
				start: "hold",
				nodes: {
					hold: { type: "wait", for: 600, then: { out: "done" } },
					done: { type: "end", result: "recovered-on-retry" },
				},
			},
		)

		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const isoA = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						const started = yield* isoA.executor.startRun({
							automation_id: automationId,
							workspace_id: WORKSPACE_ID,
							trigger_type: "manual",
						})
						if (started.status !== "started") {
							throw new Error("Expected run to start")
						}
						const runEntry = cluster.getRunEntry(started.run_id)
						yield* waitUntil(
							() => runEntry.controller.store.getRun()?.status === "waiting",
							"run to enter delay wait",
						)
						yield* isoA.close()

						// Simulate driver failure when delay alarm fires at t0 + 600s.
						cluster.setDriver({
							resumeAfterWait: () => Effect.die(new Error("transient driver crash")),
						})
						clockMs += 600_000
						yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))

						// Wait resolved in SQLite, but run hasn't progressed -> RUN_RECOVERY_JOB_ID remains armed!
						expect(runEntry.controller.store.getRun()?.status).toBe("running")
						expect(runEntry.listAlarmJobs().some((j) => j.job_id === RUN_RECOVERY_JOB_ID)).toBe(
							true,
						)

						// Attach healthy Isolate B driver and fire recovery alarm 30s later.
						const isoB = yield* makeIsolatedExecutor(cluster.layer, () => clockMs)
						cluster.setDriver(isoB.executor)
						try {
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))

							yield* waitUntil(
								() => runEntry.controller.store.getRun()?.status === "completed",
								"recovery alarm to re-drive unresumed wait",
							)
							expect(
								parseRunOutcome(runEntry.controller.store.getRun()?.outputsJson ?? ""),
							).toMatchObject({
								public_status: "succeeded",
								result: "recovered-on-retry",
							})
						} finally {
							cluster.setDriver(undefined)
							yield* isoB.close()
						}
					}),
					() => clockMs,
				),
			)
		} finally {
			cluster.close()
		}
	})
})

/**
 * A client whose handles go silent for ever once the first call `silencesAfter` says so has landed,
 * as every call does from a drive whose Worker request ran out of time: the drive stops mid-step,
 * and so does its keep-alive. Handles taken after `speak()` work, as a new drive's do.
 */
const silencingClient = (
	client: AutomationClientService,
	silencesAfter: (method: string, args: ReadonlyArray<unknown>) => boolean,
) => {
	let generation = 0
	let silentUpTo = -1
	const hang = <T extends object>(target: T): T => {
		const born = generation
		return new Proxy(target, {
			get: (object, key) => {
				const value = object[key as keyof T]
				if (typeof value !== "function") {
					return value
				}
				const call = (args: ReadonlyArray<unknown>) => {
					const out: unknown = value.apply(object, args)
					return out as Effect.Effect<unknown>
				}
				return (...args: ReadonlyArray<unknown>) =>
					Effect.suspend(() =>
						born <= silentUpTo
							? Effect.never
							: call(args).pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											if (silentUpTo < 0 && silencesAfter(String(key), args)) {
												silentUpTo = generation
											}
										}),
									),
								),
					)
			},
		})
	}
	const wrapped: AutomationClientService = {
		forAutomation: (automationId) => hang(client.forAutomation(automationId)),
		forRun: (runId) => hang(client.forRun(runId)),
	}
	return {
		layer: Layer.succeed(AutomationClient, wrapped),
		silenced: () => silentUpTo >= 0,
		speak: () => {
			generation += 1
		},
	}
}

describe("Automation run recovery after its driver goes silent", () => {
	it("re-attaches an agent step whose driver went silent mid-turn to the turn its session ran, starting no second turn", async () => {
		let clockMs = 1_700_005_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_silent_driver")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Silent driver", {
			start: "ask",
			nodes: {
				ask: {
					type: "agent",
					agent: { type: "agent", id: "agnt_silent", version: 1 },
					environment_id: "env_silent",
					prompt: "List the issues.",
					then: { done: "done", needs_action: null, error: null },
				},
				done: { type: "end", result: "{{nodes.ask.output.text}}" },
			},
		})
		// the drive goes silent as soon as it has recorded the session its step's turn runs in
		const client = silencingClient(
			cluster.client,
			(method, args) =>
				method === "patchDetails" &&
				JSON.stringify(args[0] ?? null).includes(String.raw`\"active_session\":{`),
		)
		let turns = 0
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: () =>
				Effect.sync(() => {
					turns += 1
					return {
						thinking: null,
						text: "KIR-2 is the only issue.",
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}
				}),
		}

		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const iso = yield* makeIsolatedExecutor(client.layer, () => clockMs, harness)
						const tenant = iso.tenantMem.storeFor(WORKSPACE_ID)
						const directory = iso.tenantMem.storeFor(DEFAULT_WORKSPACE_ID)
						tenant.createAgentV2({
							id: "agnt_silent",
							workspace_id: WORKSPACE_ID,
							version_id: "agtv_agnt_silent_1",
							name: "Silent Agent",
							harness: "pi",
							replies_only: false,
							model_id: "gpt-4o-mini",
							provider_credential_id: "",
							model_effort: "",
							has_system: false,
							system: "",
							has_description: false,
							description: "",
							mcp_servers: "[]",
							tools: "[]",
							skills: "[]",
							skill_history: "[]",
							subagents: "",
							metadata_json: "{}",
							now_ms: clockMs,
						})
						directory.registerAgentDirectory("agnt_silent", WORKSPACE_ID)
						tenant.createEnvironmentV2({
							id: "env_silent",
							workspace_id: WORKSPACE_ID,
							name: "Silent Env",
							description: null,
							config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
							metadata_json: "{}",
							now_ms: clockMs,
						})
						directory.registerEnvironmentDirectory("env_silent", WORKSPACE_ID)
						cluster.setDriver(iso.executor)
						try {
							const started = yield* iso.executor.startRun({
								automation_id: automationId,
								workspace_id: WORKSPACE_ID,
								trigger_type: "manual",
							})
							if (started.status !== "started") {
								throw new Error("Expected run to start")
							}
							const runEntry = cluster.getRunEntry(started.run_id)
							const activeSession = () =>
								parseRunPosition(runEntry.controller.store.getDetails().position_json)
									.active_session ?? null
							// the drive sends the step's turn, then its Worker request runs out of time
							yield* waitUntil(client.silenced, "agent step to send its turn")
							expect(activeSession()).not.toBeNull()
							yield* waitUntil(() => turns === 1, "the session to run its turn on its own")
							expect(runEntry.controller.store.getRun()?.status).toBe("running")

							// a recovery tick later, the run object's alarm finds it silent
							client.speak()
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))

							yield* waitUntil(
								() => runEntry.controller.store.getRun()?.status === "completed",
								"recovery to finish the run from the turn its session ran",
							)
							expect(
								parseRunOutcome(runEntry.controller.store.getRun()?.outputsJson ?? ""),
							).toMatchObject({ public_status: "succeeded", result: "KIR-2 is the only issue." })
							expect(turns).toBe(1)
						} finally {
							cluster.setDriver(undefined)
							yield* iso.close()
						}
					}),
					() => clockMs,
				),
			)
		} finally {
			cluster.close()
		}
	})
})
