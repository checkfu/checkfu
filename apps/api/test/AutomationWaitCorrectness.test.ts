import { POLL_STATE_KEY } from "../src/Workflow/AutomationPolling.ts"
import { fireScheduleTick } from "../src/Workflow/AutomationScheduleFiring.ts"
import { RpcCallError } from "alchemy/Rpc"
import { DatabaseSync } from "node:sqlite"
import * as Schema from "effect/Schema"
import {
	AutomationId,
	Judgment,
	SessionInputsUnresolved,
	WorkflowCode,
	WorkflowHttp,
	WorkflowResourceRefused,
	WorkflowResources,
	WorkflowHttpRefused,
	WorkflowOutputRefused,
	WorkflowOutputs,
	automationRunId,
	graphProblems,
	sessionIdOfNextRun,
} from "@checkfu/domain/Automation"
import { Harness, SessionId, submittedSessionEventId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { DEFAULT_WORKSPACE_ID, WebhookId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import { describe, expect, it, vi } from "vitest"
import { ObjectUpdating } from "../src/Placement.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../src/Session/SessionState.ts"
import { makeNodeDoSql } from "../src/Sqlite/NodeSqlStorage.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import {
	WebhookDeliveryStore,
	buildWebhookEventEnvelopeJson,
} from "../src/Webhooks/WebhookDeliveryStore.ts"
import { enqueueWebhookSubscriber } from "../src/Webhooks/WebhookEventsLive.ts"
import { makeAutomationListingRow } from "../src/Workflow/AutomationArchive.ts"
import {
	AutomationClient,
	makeAutomationClientFromStores,
} from "../src/Workflow/AutomationClient.ts"
import type { AutomationClientService } from "../src/Workflow/AutomationClient.ts"
import {
	LocalAutomationRun,
	RUN_DRIVE_JOB_KIND,
	RUN_RECOVERY_JOB_ID,
	RUN_SETTLE_JOB_ID,
	WAIT_TIMEOUT_JOB_KIND,
	makeAutomationRunObjectController,
} from "../src/Workflow/AutomationRun.do.ts"
import type {
	AutomationRunDriverService,
	AutomationRunObjectController,
	AutomationRunObjectShape,
} from "../src/Workflow/AutomationRun.do.ts"
import { AutomationRunExecutorLive } from "../src/Workflow/AutomationRunExecutor.ts"
import {
	parseRunOutcome,
	parseRunPosition,
	parseRunProgress,
	parseRunTrigger,
	readAutomationStats,
	readAutomationUserState,
} from "../src/Workflow/AutomationRunRecords.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import { previousReleaseRunCalls } from "../src/Workflow/PreviousRelease.ts"
import type {
	StartAutomationRunInput,
	StartAutomationRunResult,
} from "../src/Workflow/AutomationRunExecutorService.ts"
import {
	ADMISSION_CHECK_INTERVAL_MS,
	makeAutomationStore,
} from "../src/Workflow/AutomationStore.ts"
import type { AutomationStore, RunModelUsage } from "../src/Workflow/AutomationStore.ts"
import { makeWebhooksTestSupport } from "./helpers/WebhookTestLayer.ts"

const WORKSPACE_ID = WorkspaceId.make("ws_wait_correctness")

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
	/** how many times the run object set its platform alarm */
	readonly alarmSets: () => number
	readonly listAlarmJobs: () => ReadonlyArray<{
		readonly job_id: string
		readonly kind: string
		readonly due_at: number
	}>
}

const makeSharedAutomationCluster = (
	readNow: () => number,
	/** run objects whose alarm drives their runs in pieces */
	options?: { readonly pieces?: boolean },
) => {
	const autoDbs = new Map<string, DatabaseSync>()
	const autoStores = new Map<string, AutomationStore>()
	const runEntries = new Map<string, SharedRunEntry>()
	let activeDriver: AutomationRunDriverService | undefined
	// stands between a piece and the run object it drives, as a cut Worker would
	let wrapRun = (run: AutomationRunObjectShape) => run

	const getAutomationStore = (automationId: string): AutomationStore => {
		let store = autoStores.get(automationId)
		if (store === undefined) {
			const db = new DatabaseSync(":memory:")
			autoDbs.set(automationId, db)
			store = makeAutomationStore(makeNodeDoSql(db), readNow)
			autoStores.set(automationId, store)
		}
		return store
	}

	const getRunEntry = (runId: string): SharedRunEntry => {
		let entry = runEntries.get(runId)
		if (entry === undefined) {
			const db = new DatabaseSync(":memory:")
			const sql = makeNodeDoSql(db)
			let scheduledAt: number | null = null
			let alarmSets = 0
			const controller = makeAutomationRunObjectController({
				sql,
				now: readNow,
				alarmPlatform: {
					setAlarm: (atMs) => {
						scheduledAt = atMs
						alarmSets += 1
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
					settleExhaustedRun: (input) =>
						activeDriver?.settleExhaustedRun === undefined
							? Effect.void
							: activeDriver.settleExhaustedRun(input),
					announceWait: (input) => activeDriver?.announceWait?.(input) ?? Effect.void,
					settleRun: (input) => activeDriver?.settleRun?.(input) ?? Effect.void,
					...(options?.pieces === true
						? {
								drivePiece: (
									input: Parameters<NonNullable<AutomationRunDriverService["drivePiece"]>>[0],
								) =>
									Effect.gen(function* () {
										const local = yield* LocalAutomationRun
										if (activeDriver?.drivePiece !== undefined) {
											yield* activeDriver
												.drivePiece(input)
												.pipe(
													Effect.provideService(
														LocalAutomationRun,
														local === null ? null : { ...local, run: wrapRun(local.run) },
													),
												)
										}
									}),
							}
						: {}),
				},
				runEffect: <A>(effect: Effect.Effect<A>) =>
					Effect.runPromise(withVirtualClock(effect, readNow)),
			})
			entry = {
				db,
				controller,
				scheduledAlarmAt: () => scheduledAt,
				alarmSets: () => alarmSets,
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
		...makeAutomationClientFromStores(
			getAutomationStore,
			(runId) => getRunEntry(runId).controller.store,
		),
		forRun: (runId) => getRunEntry(runId).controller,
	}

	const setDriver = (driver: AutomationRunDriverService | undefined) => {
		activeDriver = driver
	}
	const setRunWrapper = (wrap: (run: AutomationRunObjectShape) => AutomationRunObjectShape) => {
		wrapRun = wrap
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
		runControllers: () => [...runEntries.values()].map(({ controller }) => controller),
		setDriver,
		setRunWrapper,
		close,
	}
}

const makeIsolatedExecutor = (
	automationClientLayer: Layer.Layer<AutomationClient>,
	readNow: () => number,
	/** a harness that runs agent steps' turns; their sessions are then opened directly */
	harness?: Harness["Service"],
	/** what answers the run's HTTP steps */
	http?: WorkflowHttp["Service"],
	judgment?: Judgment["Service"],
	/** where step outputs over the inline limit are stored */
	outputs?: WorkflowOutputs["Service"],
	/** what answers the run's script steps */
	code?: WorkflowCode["Service"],
	webhooks?: WebhookEvents["Service"],
	/** what answers the run's resource steps */
	resources?: WorkflowResources["Service"],
) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const tenantMem = makeTenantClientMemory(readNow)
		const sessionMem = makeSessionClientMemory(readNow)
		const sessionRunnerLayer = SessionRunnerLive.pipe(
			Layer.provide([
				sessionMem.layer,
				tenantMem.layer,
				SessionEventBusRemoteLive.pipe(Layer.provide(sessionMem.layer)),
				Layer.succeed(Harness, harness ?? noopHarness),
			]),
		)
		const executorLayer = AutomationRunExecutorLive.pipe(
			Layer.provide([
				automationClientLayer,
				tenantMem.layer,
				makeRepoClientMemory().layer,
				sessionMem.layer,
				sessionRunnerLayer,
				...(harness === undefined ? [SessionInputsUnresolved] : []),
				...(http === undefined ? [] : [Layer.succeed(WorkflowHttp, http)]),
				...(judgment === undefined ? [] : [Layer.succeed(Judgment, judgment)]),
				...(outputs === undefined ? [] : [Layer.succeed(WorkflowOutputs, outputs)]),
				...(code === undefined ? [] : [Layer.succeed(WorkflowCode, code)]),
				...(webhooks === undefined ? [] : [Layer.succeed(WebhookEvents, webhooks)]),
				...(resources === undefined ? [] : [Layer.succeed(WorkflowResources, resources)]),
				SecureRandom.layerWebCrypto,
			]),
		)
		const services = yield* Layer.buildWithScope(
			Layer.merge(executorLayer, sessionRunnerLayer),
			scope,
		)
		const executor = yield* AutomationRunExecutor.pipe(Effect.provide(services))
		const runner = yield* SessionRunner.pipe(Effect.provide(services))
		const close = () =>
			Scope.close(scope, Exit.void).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						tenantMem.close()
						sessionMem.close()
					}),
				),
			)
		return { executor, runner, close, tenantMem, sessionMem }
	})

/** Runs `body` with an executor that the cluster's alarms drive too, then closes both. */
const withExecutor = (
	cluster: ReturnType<typeof makeSharedAutomationCluster>,
	readNow: () => number,
	body: (iso: Effect.Success<ReturnType<typeof makeIsolatedExecutor>>) => Effect.Effect<void>,
	options: {
		readonly client?: AutomationClientService
		readonly harness?: Harness["Service"]
		readonly http?: WorkflowHttp["Service"]
		readonly judgment?: Judgment["Service"]
		readonly outputs?: WorkflowOutputs["Service"]
		readonly code?: WorkflowCode["Service"]
		readonly webhooks?: WebhookEvents["Service"]
		readonly resources?: WorkflowResources["Service"]
	} = {},
): Promise<void> =>
	Effect.runPromise(
		withVirtualClock(
			Effect.gen(function* () {
				const iso = yield* makeIsolatedExecutor(
					Layer.succeed(AutomationClient, options.client ?? cluster.client),
					readNow,
					options.harness,
					options.http,
					options.judgment,
					options.outputs,
					options.code,
					options.webhooks,
					options.resources,
				)
				cluster.setDriver(iso.executor)
				yield* body(iso).pipe(
					Effect.ensuring(Effect.sync(() => cluster.setDriver(undefined))),
					Effect.ensuring(iso.close()),
				)
			}),
			readNow,
		),
	).finally(cluster.close)

const startByHand = (
	executor: AutomationRunExecutor["Service"],
	automationId: AutomationId,
	body = "{}",
	trigger_payload?: Schema.Json,
) =>
	executor
		.startRun({
			automation_id: automationId,
			workspace_id: WORKSPACE_ID,
			trigger_type: "manual",
			delivery: { source: "manual", body },
			...(trigger_payload === undefined ? {} : { trigger_payload }),
		})
		.pipe(
			Effect.map((started) => {
				if (started.status !== "started") {
					throw new Error(`Expected ${automationId} to start a run, not ${started.status}`)
				}
				return started
			}),
		)

const registerAutomation = (
	store: AutomationStore,
	automationId: AutomationId,
	name: string,
	graph: AutomationGraph,
	maxConcurrency = 4,
) => {
	store.upsertConfig({
		automationId,
		tenantId: WORKSPACE_ID,
		name,
		status: "active",
		graphJson: JSON.stringify(graph),
		maxConcurrency,
	})
	store.patchDetails({ revision: 1 })
}

/** A recorded step's node and times, as its output keeps them. */
const StepTimes = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			node: Schema.optionalKey(Schema.String),
			started_at: Schema.optionalKey(Schema.Finite),
			finished_at: Schema.optionalKey(Schema.Finite),
		}),
	),
)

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
						const started = yield* startByHand(isoA.executor, automationId)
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
								const started = yield* startByHand(isoA.executor, automationId)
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
							const started = yield* startByHand(isoA.executor, parentAutoId)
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

	it("keeps both sessions cursors when inline branches stage from the same root snapshot", async () => {
		const clockMs = 1_700_003_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const autoId = AutomationId.make("auto_inline_sessions")
		const store = cluster.getAutomationStore(autoId)
		const sessions = (agent_id: string) => ({
			type: "sessions" as const,
			agent_id,
			limit: 1,
			then: { out: agent_id, none: null, error: null },
		})
		const graph: AutomationGraph = {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: {
						left: { type: "inline", start: "left" },
						right: { type: "inline", start: "right" },
					},
					then: { out: "joined", error: null },
				},
				left: sessions("agent_left"),
				right: sessions("agent_right"),
				agent_left: { type: "end", result: "left" },
				agent_right: { type: "end", result: "right" },
				joined: {
					type: "end",
					result: "{{nodes.fork.output.left.result}} / {{nodes.fork.output.right.result}}",
				},
			},
		}
		expect(graphProblems(graph)).toEqual([])
		registerAutomation(store, autoId, "Inline sessions", graph)
		let staged = 0
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (id) => {
				const run = cluster.client.forRun(id)
				return {
					...run,
					patchDetails: (patch) =>
						Effect.gen(function* () {
							if (patch.position_json?.includes('"session_cursors"') && staged < 2) {
								staged++
								yield* waitUntil(() => staged === 2, "both branches to send a cursor update")
							}
							return yield* run.patchDetails(patch)
						}),
				}
			},
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, autoId)
					const { controller } = cluster.getRunEntry(run_id)
					yield* waitUntil(
						() => controller.store.getRun()?.status === "completed",
						"both sessions branches to join",
					)
					expect(staged).toBe(2)
					expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
						public_status: "succeeded",
						result: "left / right",
					})
					for (const node of ["left", "right"]) {
						const agent = `agent_${node}`
						expect(store.getSessionCursor(JSON.stringify([node, agent, null]))).toBe(
							JSON.stringify({ after: agent, pending: [] }),
						)
					}
				}),
			{
				client,
				resources: {
					execute: ({ request }) =>
						Effect.succeed({
							exit: "out" as const,
							output: { count: 1 },
							position: { after: request.type === "sessions" ? request.agent_id : "", pending: [] },
						}),
				},
			},
		)
	})

	const mixedFork = (cluster: ReturnType<typeof makeSharedAutomationCluster>) => {
		const parent = AutomationId.make("auto_partial_timeout")
		const child = AutomationId.make("auto_slow_child")
		registerAutomation(cluster.getAutomationStore(child), child, "Slow child", {
			start: "hold",
			nodes: { hold: { type: "wait", for: 600, then: { out: null } } },
		})
		const store = cluster.getAutomationStore(parent)
		const graph: AutomationGraph = {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: {
						slow: { automation_id: child, timeout: 1 },
						read: { type: "inline", start: "recent" },
					},
					then: { out: null, error: "handled" },
				},
				recent: {
					type: "sessions",
					agent_id: "agent_a",
					limit: 1,
					then: { out: "pause", none: null, error: null },
				},
				pause: { type: "wait", for: 30, then: { out: "done" } },
				done: { type: "end", result: "read" },
				handled: { type: "end", result: "handled" },
			},
		}
		expect(graphProblems(graph)).toEqual([])
		registerAutomation(store, parent, "Partial timeout", graph)
		const key = JSON.stringify(["recent", "agent_a", null])
		const cursor = { after: "session_a", pending: [] }
		return { parent, store, key, cursor }
	}

	it.each([
		"before cancellation",
		"after cancellation",
		"before opening",
		"after opening",
		"after sibling completion",
	])("recovers a replacement parallel wait cut %s", async (where) => {
		let now = 1_700_003_000_000
		const cluster = makeSharedAutomationCluster(() => now, { pieces: true })
		const { parent, store, key, cursor } = mixedFork(cluster)
		let cut = false
		let finishSibling = Effect.void
		let earlyAnswer = false
		const interrupt = (point: string) =>
			Effect.suspend(() => {
				if (where !== point || cut) {
					return Effect.void
				}
				cut = true
				return Effect.die(new Error("Drive interrupted"))
			})
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (id) => {
				const run = cluster.client.forRun(id)
				return {
					...run,
					patchDetails: (patch) =>
						patch.cancel_requested
							? Effect.andThen(interrupt("before cancellation"), run.patchDetails(patch))
							: run.patchDetails(patch),
					endRun: (finish) =>
						run
							.endRun(finish)
							.pipe(
								Effect.tap(() =>
									finish.status === "cancelled" ? interrupt("after cancellation") : Effect.void,
								),
							),
					openWait: (args) =>
						Effect.gen(function* () {
							if (args.waitId !== "fork:t1") {
								return yield* run.openWait(args)
							}
							yield* interrupt("before opening")
							if (where === "after sibling completion" && !cut) {
								yield* finishSibling
							}
							const opened = yield* run.openWait(args)
							yield* interrupt("after opening")
							yield* interrupt("after sibling completion")
							return opened
						}),
				}
			},
		}
		await withExecutor(
			cluster,
			() => now,
			({ executor }) =>
				Effect.gen(function* () {
					cluster.setDriver({
						...executor,
						resumeAfterWait: (input) =>
							executor.resumeAfterWait(input).pipe(Effect.provideService(LocalAutomationRun, null)),
					})
					const { run_id } = yield* startByHand(executor, parent)
					const root = cluster.getRunEntry(run_id).controller
					yield* Effect.promise(() => root.fireAlarm(now))
					const start = parseRunPosition(root.store.getDetails().position_json)
					const join = start.pending_join
					if (join?.kind !== "parallel") {
						throw new Error("Expected parallel wait")
					}
					const child = cluster.getRunEntry(
						join.branches.find((b) => b.kind === "child")?.run_id ?? "",
					).controller
					const read = cluster.getRunEntry(start.branch_ids?.[0] ?? "")
					finishSibling = Effect.gen(function* () {
						now += 30_000
						yield* Effect.promise(() => read.controller.fireAlarm(now))
						yield* waitUntil(
							() => root.store.listForkBranches("fork").every((r) => r.status !== "running"),
							"the sibling to settle before opening",
						)
						earlyAnswer = true
					})
					yield* waitUntil(
						() => read.controller.store.getRun()?.status === "waiting",
						"the reader to wait",
					)
					now += 1000
					yield* Effect.promise(() => root.fireAlarm(now))
					expect(cut).toBe(true)
					expect(earlyAnswer).toBe(where === "after sibling completion")
					expect(root.store.getWait("fork")?.status).toBe("timed_out")
					if (where === "before opening") {
						expect(root.store.getWait("fork:t1")).toBeNull()
						expect(
							parseRunPosition(root.store.getDetails().position_json).pending_join?.wait_id,
						).toBe("fork:t1")
					}
					now += RECOVERY_TICK_INTERVAL_MS + 10
					yield* Effect.promise(() => root.fireAlarm(now))
					expect(child.store.getRun()?.status).toBe("cancelled")
					if (where !== "after sibling completion") {
						expect(root.store.getWait("fork:t1")).toMatchObject({
							status: "open",
							deadlineAt: start.execution_deadline,
						})
						yield* Effect.promise(() => read.controller.fireAlarm(now))
					}
					yield* waitUntil(() => root.store.getRun()?.status === "completed", "the recovered fork")
					expect(root.store.getWait("fork:t1")?.status).toBe("resolved")
					expect(parseRunProgress(root.store.getDetails().progress_json).steps).toMatchObject([
						{ node: "fork", error: { type: "workflow_child_timeout" } },
						{ node: "handled" },
					])
					expect(store.getSessionCursor(key)).toBe(JSON.stringify(cursor))
				}),
			{
				client,
				resources: {
					execute: () => Effect.succeed({ exit: "out", output: { count: 1 }, position: cursor }),
				},
			},
		)
	})

	it("keeps an inline Sessions read as a timed-out child rearms the parallel wait", async () => {
		let now = 1_700_003_000_000
		const cluster = makeSharedAutomationCluster(() => now)
		const { parent, store, key, cursor } = mixedFork(cluster)
		let reading = false
		let rearming = false
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (id) => {
				const run = cluster.client.forRun(id)
				return {
					...run,
					patchDetails: (patch) =>
						Effect.gen(function* () {
							const join = parseRunPosition(patch.position_json ?? "{}").pending_join
							if (join?.kind === "parallel" && join.timeout_round === 1 && !rearming) {
								rearming = true
								const root = cluster.getRunEntry(id).controller.store
								yield* waitUntil(
									() =>
										parseRunPosition(root.getDetails().position_json).session_cursors?.[key] !==
										undefined,
									"the sibling read to stage",
								)
							}
							return yield* run.patchDetails(patch)
						}),
				}
			},
		}
		await withExecutor(
			cluster,
			() => now,
			({ executor }) =>
				Effect.gen(function* () {
					cluster.setDriver({
						...executor,
						resumeAfterWait: (input) =>
							executor.resumeAfterWait(input).pipe(Effect.provideService(LocalAutomationRun, null)),
					})
					const { run_id } = yield* startByHand(executor, parent)
					const { controller } = cluster.getRunEntry(run_id)
					yield* waitUntil(() => reading, "the sibling to read Sessions")
					now += 1000
					yield* Effect.promise(() => controller.fireAlarm(now))
					const position = parseRunPosition(controller.store.getDetails().position_json)
					expect(rearming).toBe(true)
					const join = position.pending_join
					if (join?.kind !== "parallel") {
						throw new Error("Expected the parent to wait for its inline branch")
					}
					expect(join.timeout_round).toBe(1)
					const childId = join.branches.find((b) => b.kind === "child")?.run_id
					expect(cluster.getRunEntry(childId ?? "").controller.store.getRun()?.status).toBe(
						"cancelled",
					)
					yield* executor.resumeAfterWait({
						runId: run_id,
						waitId: join.fork_node_id,
						resolution: "timed_out",
						timedOut: true,
					})
					expect(controller.store.getWait(join.wait_id)?.status).toBe("open")
					expect(position.session_cursors?.[key]).toEqual(cursor)
					const sibling = cluster.getRunEntry(position.branch_ids?.[0] ?? "").controller
					yield* waitUntil(
						() => sibling.store.getRun()?.status === "waiting",
						"the sibling to pause",
					)
					now += 30_000
					yield* Effect.promise(() => sibling.fireAlarm(now))
					yield* waitUntil(
						() => controller.store.getRun()?.status === "completed",
						"the fork to finish",
					)
					expect(store.getSessionCursor(key)).toBe(JSON.stringify(cursor))
				}),
			{
				client,
				resources: {
					execute: () =>
						Effect.gen(function* () {
							reading = true
							yield* waitUntil(() => rearming, "the fork to rearm")
							return { exit: "out" as const, output: { count: 1 }, position: cursor }
						}),
				},
			},
		)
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
							const started = yield* startByHand(isoA.executor, autoId)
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

	it("reports a branch as its run when it goes on after an approval, waits again and ends", async () => {
		const clockMs = 1_700_003_100_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_branch_asks_twice")
		const ask = (message: string, approved: string) => ({
			type: "approve" as const,
			message,
			timeout: 3600,
			then: { approved, declined: null, timed_out: null },
		})
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Asks twice", {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: {
						asks: { type: "inline", start: "first" },
						other: { type: "inline", start: "other" },
					},
					then: { out: "joined", error: null },
				},
				first: ask("First?", "second"),
				second: ask("Second?", "asked"),
				asked: { type: "end", result: "asked" },
				other: { type: "end", result: "other" },
				joined: { type: "end", result: "joined" },
			},
		})
		const heard: Array<{ readonly event_type: string; readonly resource_id: string }> = []
		const webhooks: WebhookEvents["Service"] = {
			publish: ({ event_type, resource_id }) =>
				Effect.sync(() => {
					heard.push({ event_type, resource_id })
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const parent = cluster.getRunEntry(run_id).controller.store
					const waiting = (node: string) =>
						parseRunPosition(parent.getDetails().position_json).branch_ids?.find((id) => {
							const branch = cluster.getRunEntry(id).controller.store
							return (
								branch.getRun()?.status === "waiting" &&
								parseRunPosition(branch.getDetails().position_json).active_wait?.node === node
							)
						})
					for (const node of ["first", "second"]) {
						yield* waitUntil(() => waiting(node) !== undefined, `the approval ${node}`)
						expect(
							yield* executor.resolveWait({
								run_id: waiting(node) ?? "",
								wait_id: node,
								payload: { resolution: "approved" },
							}),
						).toEqual({ resolved: true })
					}
					yield* waitUntil(
						() => heard.some(({ event_type }) => event_type === "automation_run.succeeded"),
						"the run to end",
					)
					expect(heard.filter(({ event_type }) => event_type !== "automation_run.started")).toEqual(
						[
							{ event_type: "automation_run.waiting", resource_id: run_id },
							{ event_type: "automation_run.waiting", resource_id: run_id },
							{ event_type: "automation_run.succeeded", resource_id: run_id },
						],
					)
				}),
			{ webhooks },
		)
	})

	it("keeps the result of every child run that a list step waited for", async () => {
		const clockMs = 1_700_003_200_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const childId = AutomationId.make("auto_listed_child")
		const parentId = AutomationId.make("auto_listing_parent")
		registerAutomation(cluster.getAutomationStore(childId), childId, "Child", {
			start: "ask",
			nodes: {
				ask: {
					type: "approve",
					message: "Go on?",
					timeout: 3600,
					then: { approved: "done", declined: null, timed_out: null },
				},
				done: { type: "end", result: "approved" },
			},
		})
		registerAutomation(cluster.getAutomationStore(parentId), parentId, "Parent", {
			start: "each",
			nodes: {
				each: {
					type: "each",
					items: "{{trigger.body}}",
					do: { type: "run", automation_id: childId, timeout: 3600 },
					then: { out: null, error: null },
				},
			},
		})
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, parentId, '["one","two"]')
					const parent = cluster.getRunEntry(run_id).controller.store
					const childRuns = [1, 2].map((n) => automationRunId(childId, n))
					for (const child of childRuns) {
						const store = cluster.getRunEntry(child).controller.store
						yield* waitUntil(() => store.getRun()?.status === "waiting", "the child to ask")
						yield* executor.resolveWait({
							run_id: child,
							wait_id: "ask",
							payload: { resolution: "approved" },
						})
					}
					yield* waitUntil(() => parent.getRun()?.status === "completed", "the list step to end")
					expect(parseRunProgress(parent.getDetails().progress_json).steps).toMatchObject([
						{
							node: "each",
							output: childRuns.map((child) => ({
								run_id: child,
								status: "succeeded",
								result: "approved",
							})),
						},
					])
				}),
		)
	})

	it.each([
		["tells its parent", false],
		["is cut before it tells its parent", true],
	])("ends a parallel path once when a run of v0.0.9 ends it and %s", async (_, cut) => {
		let clockMs = 1_700_004_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_path_of_v009")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Old paths", {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: {
						first: { type: "inline", start: "first_end" },
						second: { type: "inline", start: "second_end" },
					},
					then: { out: "joined", error: "err" },
				},
				first_end: { type: "end", result: "one" },
				second_end: { type: "end", result: "two" },
				joined: {
					type: "end",
					result: "{{nodes.fork.output.first.result}} / {{nodes.fork.output.second.result}}",
				},
				err: { type: "end", result: "fork-error" },
			},
		})
		const ended: Array<string> = []
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (id) => {
				const object = cluster.client.forRun(id)
				const { finishRun } = previousReleaseRunCalls(object)
				return !id.startsWith("wfbranch_")
					? object
					: {
							...object,
							// v0.0.9 writes the end and the position in two calls, and clears no settlement.
							endRun: ({ status, outputsJson, error, positionJson }) =>
								Effect.gen(function* () {
									yield* finishRun(status, outputsJson, error)
									ended.push(id)
									if (cut) {
										return false
									}
									yield* object.patchDetails({ position_json: positionJson })
									return true
								}),
							settled: () => Effect.void,
						}
			},
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const started = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(started.run_id)
					yield* waitUntil(() => ended.length === 2, "both paths to end")
					const paths = ended.map((id) => cluster.getRunEntry(id).controller)
					const first = paths.map(({ store }) => store.getRun())
					expect(first).toEqual([
						expect.objectContaining({ status: "completed", error: null }),
						expect.objectContaining({ status: "completed", error: null }),
					])
					for (const path of paths) {
						yield* previousReleaseRunCalls(path).finishRun(
							"failed",
							JSON.stringify({ public_status: "failed" }),
							"again",
						)
					}
					expect(paths.map(({ store }) => store.getRun())).toEqual(first)
					const done = () => controller.store.getRun()?.status === "completed"
					if (cut) {
						expect(done()).toBe(false)
					} else {
						yield* waitUntil(done, "the run to end")
					}
					const atEnd = controller.store.getRun()
					clockMs += RECOVERY_TICK_INTERVAL_MS
					for (const path of paths) {
						yield* Effect.promise(() => path.fireAlarm(clockMs))
					}
					yield* waitUntil(done, "the run to end")
					if (!cut) {
						expect(controller.store.getRun()).toEqual(atEnd)
					}
					expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
						public_status: "succeeded",
						result: "one / two",
					})
					expect(
						parseRunProgress(controller.store.getDetails().progress_json).steps.map(
							({ node }) => node,
						),
					).toEqual(["fork", "joined"])
				}),
			{ client },
		)
		cluster.close()
	})

	it("cancels every child of a cancelled run, one out of reach at the parent's next ring", async () => {
		let clockMs = 1_700_004_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const parentId = AutomationId.make("auto_cancelled_parent")
		const childId = AutomationId.make("auto_cancelled_child")
		registerAutomation(cluster.getAutomationStore(childId), childId, "Child", {
			start: "hold",
			nodes: { hold: { type: "wait", for: 600, then: { out: null } } },
		})
		const child = { automation_id: childId }
		registerAutomation(cluster.getAutomationStore(parentId), parentId, "Parent", {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: { first: child, second: child },
					then: { out: null, error: null },
				},
			},
		})
		let unreachable: string | undefined
		const status = (id: string) => cluster.getRunEntry(id).controller.store.getRun()?.status
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (id) =>
				id === unreachable
					? { ...cluster.client.forRun(id), getRun: () => Effect.die(new Error("Reset")) }
					: cluster.client.forRun(id),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const started = yield* startByHand(executor, parentId)
					const { controller } = cluster.getRunEntry(started.run_id)
					const children = () => {
						const join = parseRunPosition(controller.store.getDetails().position_json).pending_join
						return join?.kind === "parallel"
							? join.branches.flatMap(({ run_id }) => run_id ?? [])
							: []
					}
					yield* waitUntil(
						() => children().filter((id) => status(id) === "waiting").length === 2,
						"both children to wait",
					)
					const [first = "", second = ""] = children()
					unreachable = first
					expect(yield* executor.requestCancel(started.run_id)).toEqual({ cancelled: true })
					expect([status(first), status(second)]).toEqual(["waiting", "cancelled"])

					unreachable = undefined
					clockMs += RECOVERY_TICK_INTERVAL_MS
					yield* Effect.promise(() => controller.fireAlarm(clockMs))
					expect(status(first)).toBe("cancelled")
				}),
			{ client },
		)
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
						const started = yield* startByHand(isoA.executor, automationId)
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

/** Seeds the agent and the environment an agent step opens its session with. */
const seedAgent = (
	tenantMem: ReturnType<typeof makeTenantClientMemory>,
	nowMs: number,
	agentId: string,
	environmentId: string,
) => {
	const tenant = tenantMem.storeFor(WORKSPACE_ID)
	const directory = tenantMem.storeFor(DEFAULT_WORKSPACE_ID)
	tenant.createAgentV2({
		id: agentId,
		workspace_id: WORKSPACE_ID,
		version_id: `agtv_${agentId}_1`,
		name: "Agent",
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
		now_ms: nowMs,
	})
	directory.registerAgentDirectory(agentId, WORKSPACE_ID)
	tenant.createEnvironmentV2({
		id: environmentId,
		workspace_id: WORKSPACE_ID,
		name: "Env",
		description: null,
		config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
		metadata_json: "{}",
		now_ms: nowMs,
	})
	directory.registerEnvironmentDirectory(environmentId, WORKSPACE_ID)
}

/**
 * A client whose handles go silent for ever once the first call `silencesAfter` says so has landed,
 * as every call does from a drive whose Worker request ran out of time: the drive stops mid-step,
 * and so does its keep-alive. Handles taken after `speak()` work, as a new drive's do.
 */
const silencingClient = (
	client: AutomationClientService,
	silencesAfter: (method: string, args: ReadonlyArray<unknown>) => boolean,
	interruption: "silent" | "disconnect" = "silent",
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
						interruption === "silent" && born <= silentUpTo
							? Effect.never
							: call(args).pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											if (silentUpTo < 0 && silencesAfter(String(key), args)) {
												silentUpTo = generation
												if (interruption === "disconnect") {
													throw new RpcCallError({
														method: String(key),
														cause: Object.assign(new Error("Network connection lost."), {
															retryable: true,
														}),
													})
												}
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
		client: wrapped,
		layer: Layer.succeed(AutomationClient, wrapped),
		hold: hang,
		silenced: () => silentUpTo >= 0,
		speak: () => {
			generation += 1
		},
	}
}

/** A run object no call reaches, as from a piece whose Worker is cut before it does anything. */
const unreachable = (run: AutomationRunObjectShape): AutomationRunObjectShape =>
	new Proxy(run, {
		get: (object, key) => {
			const value = object[key as keyof AutomationRunObjectShape]
			return typeof value === "function" ? () => Effect.never : value
		},
	})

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

		await withExecutor(
			cluster,
			() => clockMs,
			(iso) =>
				Effect.gen(function* () {
					seedAgent(iso.tenantMem, clockMs, "agnt_silent", "env_silent")
					const started = yield* startByHand(iso.executor, automationId)
					const runEntry = cluster.getRunEntry(started.run_id)
					const activeSession = () =>
						parseRunPosition(runEntry.controller.store.getDetails().position_json).active_session ??
						null
					// the drive sends the step's turn, then its Worker request runs out of time
					yield* waitUntil(client.silenced, "agent step to send its turn")
					const session = iso.sessionMem.controllerFor(activeSession()?.session_id ?? "")
					yield* waitUntil(() => turns === 1, "the session to run its turn on its own")
					expect(runEntry.controller.store.getRun()?.status).toBe("running")
					yield* session.getState().pipe(
						Effect.repeat({
							until: ({ status }) => status === "idle",
							schedule: Schedule.spaced("10 millis"),
							times: 200,
						}),
					)
					// more events of a later turn than one read of the session holds
					for (const index of Array.from({ length: 40 }).keys()) {
						yield* session.appendEvent({
							type: "agent.tool_result",
							turn: 2,
							eventId: `later_${index}`,
							payload: {},
						})
					}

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
				}),
			{ client: client.client, harness },
		)
	})

	it.each([
		["child", 1],
		["parallel", 2],
	] as const)(
		"finds the %s run it started when it is cut before it waits for it",
		async (kind, runs) => {
			let clockMs = 1_700_008_000_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const childId = AutomationId.make("auto_found_child")
			const parentId = AutomationId.make("auto_cut_parent")
			const childStore = cluster.getAutomationStore(childId)
			registerAutomation(childStore, childId, "Child", {
				start: "done",
				nodes: { done: { type: "end", result: "ok" } },
			})
			const then = { out: "done", error: null }
			registerAutomation(cluster.getAutomationStore(parentId), parentId, "Parent", {
				start: "sub",
				nodes: {
					sub:
						kind === "child"
							? { type: "run", automation_id: childId, timeout: 300, then }
							: {
									type: "parallel",
									branches: {
										first: { automation_id: childId },
										second: { automation_id: childId },
									},
									then,
								},
					done: { type: "end", result: "joined" },
				},
			})
			// the parent's Worker is cut as soon as the child's run exists
			let starts = 0
			const cut = silencingClient(
				cluster.client,
				(method) => method === "initRun" && ++starts === 2,
			)
			cluster.setRunWrapper(cut.hold)
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const parent = cluster.getRunEntry((yield* startByHand(executor, parentId)).run_id)
						const children = [1, 2]
							.slice(0, runs)
							.map((run) => cluster.getRunEntry(automationRunId(childId, run)))
						void parent.controller.fireAlarm(clockMs)
						yield* waitUntil(cut.silenced, "the parent to start its child and be cut")
						cut.speak()
						for (const { controller } of [...children, parent, ...children]) {
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => controller.fireAlarm(clockMs))
						}
						yield* waitUntil(
							() => parent.controller.store.getRun()?.status === "completed",
							"the parent to go on",
						)
						expect(childStore.getDetails().runs_count).toBe(runs)
					}),
				{ client: cut.client },
			)
		},
	)

	it.each([
		["wait", "before it opens the wait", String.raw`\"active_wait\":{`, '["one"]'],
		["child", "as it takes the result", String.raw`\"pending_join\":null`, '["one"]'],
		["each", "as it takes the result", String.raw`\"pending_join\":null`, '["one"]'],
		["each", "before it waits for item two", String.raw`\"item_index\":1`, '["one","two"]'],
		["parallel", "as it takes the result", String.raw`\"pending_join\":null`, '["one"]'],
	] as const)("goes on after a %s when it is cut %s", async (kind, _when, saved, items) => {
		let clockMs = 1_700_007_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const childId = AutomationId.make("auto_joined_child")
		const parentId = AutomationId.make("auto_joining_parent")
		registerAutomation(cluster.getAutomationStore(childId), childId, "Child", {
			start: "done",
			nodes: { done: { type: "end", result: "ok" } },
		})
		const child = { automation_id: childId }
		const then = { out: "done", error: null }
		const first = {
			wait: { type: "wait", for: 60, then: { out: "done" } },
			child: { type: "run", ...child, timeout: 3600, then },
			each: {
				type: "each",
				items: "{{trigger.body}}",
				do: { type: "run", ...child, timeout: 3600 },
				then,
			},
			parallel: { type: "parallel", branches: { first: child, second: child }, then },
		} satisfies Readonly<Record<string, AutomationGraph["nodes"][string]>>
		registerAutomation(cluster.getAutomationStore(parentId), parentId, "Parent", {
			start: "first",
			nodes: {
				first: first[kind],
				done: { type: "end", result: "joined" },
			},
		})
		const cut = silencingClient(
			cluster.client,
			(method, args) =>
				method === "patchDetails" && JSON.stringify(args[0] ?? null).includes(saved),
		)
		cluster.setRunWrapper(cut.hold)
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const parent = cluster.getRunEntry((yield* startByHand(executor, parentId, items)).run_id)
					const run = () => parent.controller.store.getRun()
					const children = [1, 2].map((n) => cluster.getRunEntry(automationRunId(childId, n)))
					void parent.controller.fireAlarm(clockMs)
					yield* waitUntil(
						() => cut.silenced() || run()?.status === "waiting",
						"the parent to park",
					)
					clockMs += RECOVERY_TICK_INTERVAL_MS
					for (const { controller } of children) {
						void controller.fireAlarm(clockMs)
					}
					yield* waitUntil(cut.silenced, "the parent to be cut")
					cut.speak()
					for (let ring = 0; ring < 2; ring += 1) {
						clockMs += 60_000
						yield* Effect.promise(() => parent.controller.fireAlarm(clockMs))
						for (const { controller } of children) {
							void controller.fireAlarm(clockMs)
						}
					}
					yield* waitUntil(() => run()?.status === "completed", "the parent to go on")
					expect(parseRunOutcome(run()?.outputsJson ?? "")?.result).toBe("joined")
					expect(
						cluster.getRunEntry(automationRunId(childId, 3)).controller.store.getRun(),
					).toBeNull()
				}),
			{ client: cut.client },
		)
	})

	it.each([
		["between two steps", "fetch"],
		["after its last step", "done"],
	])("goes on at the recovery tick when it is cut %s", async (_when, recorded) => {
		let clockMs = 1_700_008_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cut_between")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cut between", {
			start: "fetch",
			nodes: {
				fetch: {
					type: "http",
					method: "GET",
					url: "https://example.com/issues",
					then: { out: "done", error: null, refused: null },
				},
				done: { type: "end", result: "{{nodes.fetch.output.body}}" },
			},
		})
		let sends = 0
		const http: WorkflowHttp["Service"] = {
			send: () =>
				Effect.sync(() => {
					sends += 1
					return { output: { status: 200, body: "fetched" } }
				}),
		}
		const cut = silencingClient(cluster.client, (method) => {
			const details = cluster.getRunEntry(automationRunId(automationId, 1)).controller.store
			return (
				method === "patchDetails" &&
				parseRunProgress(details.getDetails().progress_json).steps.at(-1)?.node === recorded
			)
		})
		cluster.setRunWrapper(cut.hold)
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					void controller.fireAlarm(clockMs)
					yield* waitUntil(cut.silenced, "the piece to record its step and be cut")
					cut.speak()
					clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
					yield* Effect.promise(() => controller.fireAlarm(clockMs))
					const run = controller.store.getRun()
					expect(run?.status).toBe("completed")
					expect(parseRunOutcome(run?.outputsJson ?? "")).toMatchObject({
						public_status: "succeeded",
						result: "fetched",
					})
					const { steps } = parseRunProgress(controller.store.getDetails().progress_json)
					expect(steps.map(({ node }) => node)).toEqual(["fetch", "done"])
					expect(sends).toBe(1)
				}),
			{ http },
		)
	})

	it.each([
		["before it opens its session"],
		["after it sent its message"],
		["after it sent an incoming event and its message"],
		["and the session it opened is archived before it goes on"],
	] as const)(
		"starts an agent step once, with an earlier step's whole output, when it is cut %s",
		async (when) => {
			let clockMs = 1_700_008_500_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_last_agent")
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Last agent", {
				start: "fetch",
				nodes: {
					fetch: {
						type: "http",
						method: "GET",
						url: "https://example.com/issues",
						then: { out: "ask", error: null, refused: null },
					},
					ask: {
						type: "agent",
						agent: { type: "agent", id: "agnt_last", version: 1 },
						environment_id: "env_last",
						prompt: "{{nodes.fetch.output.body}}",
					},
				},
			})
			const body = `${"x".repeat(3000)} the last issue`
			const http: WorkflowHttp["Service"] = {
				send: () => Effect.succeed({ output: { status: 200, body } }),
			}
			const stored = new Map<string, Schema.Json>()
			const outputs: WorkflowOutputs["Service"] = {
				put: ({ output }) =>
					Effect.sync(() => {
						const sha256 = String(stored.size).padStart(64, "0")
						stored.set(sha256, output)
						return { size_bytes: JSON.stringify(output).length, sha256 }
					}),
				find: () => Effect.succeed({ reference: null }),
				get: ({ reference }) =>
					Effect.sync(() => {
						const output = stored.get(reference.sha256)
						return { stored: output === undefined ? null : { output } }
					}),
				preview: () => Effect.succeed({}),
				eraseRun: () => Effect.succeed({}),
				eraseAutomation: () => Effect.succeed({}),
			}
			let turns = 0
			const harness: Harness["Service"] = {
				...noopHarness,
				runTurn: () =>
					Effect.sync(() => {
						turns += 1
						return {
							thinking: null,
							text: "Done.",
							stop_reason: { type: "end_turn" as const },
							input_tokens: 1,
							output_tokens: 1,
						}
					}),
			}
			const last = cluster.getRunEntry(automationRunId(automationId, 1)).controller
			let messages = (): ReadonlyArray<string> => []
			const event = when.includes("incoming event")
				? { source: "linear", event: "Issue.create", issue_id: "issue-1" }
				: undefined
			const sent = event === undefined ? 1 : 2
			const cut = silencingClient(cluster.client, (method) =>
				when === "before it opens its session"
					? method === "patchDetails" &&
						parseRunProgress(last.store.getDetails().progress_json).steps.at(-1)?.node === "ask"
					: method === "getDetails" && messages().length === sent,
			)
			cluster.setRunWrapper(cut.hold)
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor, sessionMem, tenantMem }) =>
					Effect.gen(function* () {
						seedAgent(tenantMem, clockMs, "agnt_last", "env_last")
						const session_id = sessionIdOfNextRun(automationId, 0)
						const session = sessionMem.storeFor(session_id)
						messages = () =>
							session.listEvents({ types: ["user.message"] }).data.map((event) => event.payloadJson)
						yield* startByHand(executor, automationId, "{}", event)
						void last.fireAlarm(clockMs)
						yield* waitUntil(cut.silenced, "the piece to be cut in its last step")
						expect(last.store.getRun()?.status).toBe("running")
						if (when.includes("archived")) {
							yield* waitUntil(() => session.getState().status === "idle", "the turn to end")
							session.patchDetails({ archived: true })
						}
						cut.speak()
						clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
						yield* Effect.promise(() => last.fireAlarm(clockMs))
						yield* waitUntil(() => last.store.getRun()?.status !== "running", "the run to end")
						expect(parseRunOutcome(last.store.getRun()?.outputsJson ?? "")).toMatchObject({
							public_status: "started",
							session_id,
						})
						yield* waitUntil(
							() => turns >= 1 && session.getState().status === "idle",
							"the turn to end",
						)
						expect(turns).toBe(1)
						expect(messages()).toHaveLength(sent)
						expect(messages().at(-1)).toContain(body)
					}),
				{ harness, http, outputs },
			)
		},
	)

	it("sends a branch's last agent step its own message each time the branch runs", async () => {
		const clockMs = 1_700_008_700_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_branch_again")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Branch again", {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: {
						left: { type: "inline", start: "ask" },
						right: { type: "inline", start: "right" },
					},
					then: { out: "again", error: null },
				},
				ask: {
					type: "agent",
					agent: { type: "agent", id: "agnt_branch", version: 1 },
					environment_id: "env_branch",
					prompt: "Look again.",
				},
				right: { type: "end", result: "right" },
				again: {
					type: "if",
					cases: [
						{
							when: { all: [{ value: "again", op: "equals", to: "again" }] },
							then: "fork",
						},
					],
					else: "done",
					repeat: { exit: "case_1", max_attempts: 2, exhausted: "done" },
				},
				done: { type: "end", result: "{{nodes.fork.output.left.result}}" },
			},
		})
		let turns = 0
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: () =>
				Effect.sync(() => {
					turns += 1
					return {
						thinking: null,
						text: `reply ${turns}`,
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor, tenantMem }) =>
				Effect.gen(function* () {
					seedAgent(tenantMem, clockMs, "agnt_branch", "env_branch")
					const { run_id } = yield* startByHand(executor, automationId)
					const run = () => cluster.getRunEntry(run_id).controller.store.getRun()
					yield* waitUntil(() => run()?.status === "completed", "the run to end", 8000)
					const { result } = parseRunOutcome(run()?.outputsJson ?? "") ?? {}
					expect(turns).toBeGreaterThan(1)
					expect(result).toBe(`reply ${turns}`)
				}),
			{ harness },
		)
	}, 15_000)

	it.each([
		["before it writes the state", "patchDetails", "script_result"],
		["as it writes the state", "resetStateValues|replaceState", ""],
		["before its step is recorded", "recordStep", ""],
	])(
		"runs a script once and applies its state once when it is cut %s",
		async (_when, on, saved) => {
			let clockMs = 1_700_009_500_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_cut_script")
			const store = cluster.getAutomationStore(automationId)
			registerAutomation(store, automationId, "Cut script", {
				start: "count",
				nodes: {
					count: { type: "code", script: "count", then: { out: "done", error: null } },
					done: { type: "end", result: "{{nodes.count.output}}" },
				},
			})
			for (const [key, value] of Object.entries({ count: 1, kept: "yes", old: "x" })) {
				store.setStateValue(key, JSON.stringify(value))
			}
			let scripts = 0
			const code: WorkflowCode["Service"] = {
				run: ({ request }) =>
					Effect.sync(() => {
						scripts += 1
						const count = Number(request.state?.["count"] ?? 0) + 1
						return { output: `count ${count}`, state_writes: { set: { count }, delete: ["old"] } }
					}),
			}
			const cut = silencingClient(
				cluster.client,
				(method, args) =>
					on.split("|").includes(method) && JSON.stringify(args[0] ?? null).includes(saved),
			)
			cluster.setRunWrapper(cut.hold)
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const { run_id } = yield* startByHand(executor, automationId)
						const { controller } = cluster.getRunEntry(run_id)
						void controller.fireAlarm(clockMs)
						yield* waitUntil(cut.silenced, "the piece to be cut")
						cut.speak()
						clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
							public_status: "succeeded",
							result: "count 2",
						})
						expect(
							yield* readAutomationUserState(cluster.client.forAutomation(automationId)),
						).toEqual({ revision: 1, values: { count: 2, kept: "yes" } })
						expect(scripts).toBe(1)
						expect(
							parseRunPosition(controller.store.getDetails().position_json),
						).not.toHaveProperty("script_result")
					}),
				{ client: cut.client, code },
			)
		},
	)

	it.each([
		["at the start", "once", null],
		["where the last run stopped", "once", { after: "s1", pending: [] }],
		["the first item of an each", "for each item", null],
		["the same place after a read that fails", "in vain", { after: "s1", pending: [] }],
	] as const)(
		"reads the same sessions again, from %s, when it is cut",
		async (_where, reads, before) => {
			let clockMs = 1_700_009_600_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_cut_sessions")
			const store = cluster.getAutomationStore(automationId)
			registerAutomation(store, automationId, "Cut sessions", {
				start: "recent",
				nodes: {
					recent:
						reads === "for each item"
							? {
									type: "each",
									items: "{{trigger.body}}",
									do: { type: "sessions", agent_id: "agent_1", limit: 1 },
									then: { out: "done", error: null },
								}
							: {
									type: "sessions",
									agent_id: "agent_1",
									limit: 10,
									then: { out: "done", none: "done", error: "done" },
								},
					done: { type: "end", result: "read" },
				},
			})
			const cursorKey = JSON.stringify(["recent", "agent_1", null])
			if (before !== null) {
				store.setSessionCursor(cursorKey, JSON.stringify(before))
			}
			const read: Array<string> = []
			const resources: WorkflowResources["Service"] = {
				execute: ({ position }) =>
					Effect.suspend(() => {
						const ids = ["s1", "s2", "s3"]
							.filter((id) => id > (position?.after ?? ""))
							.slice(0, reads === "for each item" ? 1 : 3)
						read.push(ids.join(" "))
						return reads === "in vain" && read.length === 2
							? Effect.fail(
									WorkflowResourceRefused.make({
										error_type: "workflow_resource_unavailable",
										message: "The sessions could not be read.",
										unrecoverable: false,
									}),
								)
							: Effect.succeed({
									exit: "out" as const,
									output: { count: ids.length },
									position: { after: ids.at(-1) ?? "", pending: [] },
								})
					}),
			}
			const cut = silencingClient(cluster.client, (method) => method === "recordStep")
			cluster.setRunWrapper(cut.hold)
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const { run_id } = yield* startByHand(executor, automationId, '["a","b"]')
						const { controller } = cluster.getRunEntry(run_id)
						void controller.fireAlarm(clockMs)
						yield* waitUntil(cut.silenced, "the piece to be cut")
						cut.speak()
						clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
							public_status: "succeeded",
							result: "read",
						})
						const once =
							reads === "for each item" ? ["s1", "s2"] : [before === null ? "s1 s2 s3" : "s2 s3"]
						expect(read).toEqual([...once, ...once])
						expect(JSON.parse(store.getSessionCursor(cursorKey) ?? "null")).toEqual(
							reads === "in vain"
								? before
								: { after: reads === "for each item" ? "s2" : "s3", pending: [] },
						)
						expect(
							parseRunPosition(controller.store.getDetails().position_json),
						).not.toHaveProperty("session_cursor_starts")
					}),
				{ client: cut.client, resources },
			)
		},
	)

	it.each([
		["approval", "is cut", Effect.never],
		["approval", "fails", Effect.die(new Error("tenant unreachable"))],
		["delay", "is cut", Effect.never],
	] as const)(
		"announces a wait (%s) from the alarm when its event %s",
		async (kind, _how, first) => {
			let clockMs = 1_700_009_700_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_cut_waiting")
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cut waiting", {
				start: "hold",
				nodes: {
					hold:
						kind === "approval"
							? {
									type: "approve",
									message: "Go?",
									timeout: 3600,
									then: { approved: null, declined: null, timed_out: null },
								}
							: { type: "wait", for: 3600, then: { out: null } },
				},
			})
			let attempts = 0
			const heard: Array<string> = []
			const webhooks: WebhookEvents["Service"] = {
				publish: (event) =>
					Effect.suspend(() => {
						if (event.event_type !== "automation_run.waiting") {
							return Effect.void
						}
						attempts += 1
						if (attempts === 1) {
							return first
						}
						heard.push(event.event_id)
						return Effect.void
					}),
			}
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const { run_id } = yield* startByHand(executor, automationId)
						const { controller, listAlarmJobs } = cluster.getRunEntry(run_id)
						void controller.fireAlarm(clockMs)
						yield* waitUntil(() => attempts === 1, "the event to be sent")
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(heard).toEqual([`evt_${run_id}_waiting_hold`])
						expect(controller.store.getRun()?.status).toBe("waiting")
						expect(listAlarmJobs().map((job) => job.kind)).toEqual([WAIT_TIMEOUT_JOB_KIND])
						// a late word about this wait leaves the next one to be announced
						yield* controller.openWait({ waitId: "next", nodeId: "next", kind, announce: true })
						yield* controller.announced("hold")
						expect(listAlarmJobs()).toHaveLength(2)
						yield* controller.announced("next")
						expect(listAlarmJobs()).toHaveLength(1)
					}),
				{ webhooks },
			)
		},
	)

	it.each(["at once", "from the alarm"] as const)(
		"announces each approval that waits in a parallel branch %s, as its run",
		async (when) => {
			let clockMs = 1_700_009_750_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_branch_waiting")
			const ask = (message: string) => ({
				type: "approve" as const,
				message,
				timeout: 3600,
				then: { approved: null, declined: null, timed_out: null },
			})
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Branches", {
				start: "fork",
				nodes: {
					fork: {
						type: "parallel",
						branches: {
							stock: { type: "inline", start: "stock" },
							price: { type: "inline", start: "price" },
						},
						then: { out: null, error: null },
					},
					stock: ask("Reserve it?"),
					price: ask("Accept the price?"),
				},
			})
			let failing = when === "from the alarm"
			let refused = 0
			const heard: Array<{
				readonly event_id: string
				readonly resource_id: string
				readonly automation_id: string | undefined
			}> = []
			const webhooks: WebhookEvents["Service"] = {
				publish: (event) =>
					Effect.suspend(() => {
						if (event.event_type !== "automation_run.waiting") {
							return Effect.void
						}
						if (failing) {
							refused += 1
							return Effect.die(new Error("tenant unreachable"))
						}
						heard.push({
							event_id: event.event_id,
							resource_id: event.resource_id,
							automation_id: event.automation_id,
						})
						return Effect.void
					}),
			}
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const { run_id } = yield* startByHand(executor, automationId)
						const { controller } = cluster.getRunEntry(run_id)
						void controller.fireAlarm(clockMs)
						if (failing) {
							yield* waitUntil(() => refused === 2, "both events to be sent")
							failing = false
							clockMs += RECOVERY_TICK_INTERVAL_MS
							for (const { branchId } of controller.store.listForkBranches("fork")) {
								yield* Effect.promise(() =>
									cluster.getRunEntry(branchId).controller.fireAlarm(clockMs),
								)
							}
						}
						yield* waitUntil(() => heard.length === 2, "both approvals to be announced")
						expect(heard.toSorted((a, b) => a.event_id.localeCompare(b.event_id))).toEqual(
							controller.store
								.listForkBranches("fork")
								.map(({ branchId }) => {
									const node = parseRunPosition(
										cluster.getRunEntry(branchId).controller.store.getDetails().position_json,
									).active_wait?.node
									return {
										event_id: `evt_${branchId}_waiting_${String(node)}`,
										resource_id: run_id,
										automation_id: automationId,
									}
								})
								.toSorted((a, b) => a.event_id.localeCompare(b.event_id)),
						)
					}),
				{ webhooks },
			)
		},
	)

	it("announces an approval in a branch of a branch as the run that a person can open", async () => {
		const clockMs = 1_700_009_760_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_nested_branch_waiting")
		const ask = (message: string) => ({
			type: "approve" as const,
			message,
			timeout: 3600,
			then: { approved: null, declined: null, timed_out: null },
		})
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Nested", {
			start: "outer",
			nodes: {
				outer: {
					type: "parallel",
					branches: {
						near: { type: "inline", start: "near" },
						deep: { type: "inline", start: "inner" },
					},
					then: { out: null, error: null },
				},
				inner: {
					type: "parallel",
					branches: {
						left: { type: "inline", start: "left" },
						right: { type: "inline", start: "right" },
					},
					then: { out: null, error: null },
				},
				near: ask("Near?"),
				left: ask("Left?"),
				right: ask("Right?"),
			},
		})
		const heard: Array<{ readonly event_id: string; readonly resource_id: string }> = []
		const webhooks: WebhookEvents["Service"] = {
			publish: ({ event_type, event_id, resource_id }) =>
				Effect.sync(() => {
					if (event_type === "automation_run.waiting") {
						heard.push({ event_id, resource_id })
					}
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					void cluster.getRunEntry(run_id).controller.fireAlarm(clockMs)
					yield* waitUntil(() => heard.length >= 3, "the three approvals to be announced")
					expect(heard).toHaveLength(3)
					expect(new Set(heard.map(({ event_id }) => event_id.split("_waiting_")[1]))).toEqual(
						new Set(["near", "left", "right"]),
					)
					expect(new Set(heard.map(({ resource_id }) => resource_id))).toEqual(new Set([run_id]))
				}),
			{ webhooks },
		)
	})

	const branchExists = (args: ReadonlyArray<unknown>) =>
		JSON.stringify(args[0] ?? null).includes('"runId":"wfbranch_')
	const branchSetUp = (args: ReadonlyArray<unknown>) =>
		JSON.stringify(args[0] ?? null).includes("inherited_steps")
	const fetchPath = (path: string, out: string) => ({
		type: "http" as const,
		method: "GET" as const,
		url: `https://example.com/${path}`,
		then: { out, error: null, refused: null },
	})
	const takeUpFork = (
		cluster: ReturnType<typeof makeSharedAutomationCluster>,
		runId: string,
		tick: () => number,
	) =>
		Effect.gen(function* () {
			const { controller } = cluster.getRunEntry(runId)
			const ended = () => ["completed", "failed"].includes(controller.store.getRun()?.status ?? "")
			for (let round = 0; round < 3 && !ended(); round += 1) {
				const nowMs = tick()
				const branches = controller.store
					.listForkBranches("fork")
					.map((row) => cluster.getRunEntry(row.branchId))
				for (const entry of [...branches, { controller }]) {
					yield* Effect.promise(() => entry.controller.fireAlarm(nowMs))
				}
				// what the alarms started in the background ends long before the next tick
				yield* Effect.promise(
					() =>
						new Promise<void>((resolve) => {
							setTimeout(resolve, 100)
						}),
				)
			}
			yield* waitUntil(ended, "the parent to go on")
			return parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")
		})

	it.each([
		["one branch exists", "initRun", branchExists, 1, 0],
		["one branch is set up", "patchDetails", branchSetUp, 1, 0],
		["both branches are set up", "patchDetails", branchSetUp, 2, 0],
		["one branch exists, which then gives up", "initRun", branchExists, 1, 4],
	] as const)(
		"runs each branch at most once when the parent is cut as soon as %s",
		async (_when, method, matches, count, ticksAlone) => {
			let clockMs = 1_700_009_800_000
			const tick = () => (clockMs += RECOVERY_TICK_INTERVAL_MS)
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_cut_fork")
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cut fork", {
				start: "seed",
				nodes: {
					seed: fetchPath("seed", "fork"),
					fork: {
						type: "parallel",
						branches: {
							left: { type: "inline", start: "left" },
							right: { type: "inline", start: "right" },
						},
						then: { out: "done", error: null },
					},
					left: fetchPath("left?{{nodes.seed.output.body}}", "ended"),
					right: fetchPath("right?{{nodes.seed.output.body}}", "ended"),
					ended: { type: "end", result: "branch" },
					done: {
						type: "end",
						result: "{{nodes.fork.output.left.result}} {{nodes.fork.output.right.result}}",
					},
				},
			})
			const sent: Array<string> = []
			const http: WorkflowHttp["Service"] = {
				send: ({ request }) =>
					Effect.sync(() => {
						sent.push(request.url)
						return { output: { status: 200, body: "ok" } }
					}),
			}
			let seen = 0
			const cut = silencingClient(
				cluster.client,
				(called, args) => called === method && matches(args) && ++seen === count,
			)
			cluster.setRunWrapper(cut.hold)
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const { run_id } = yield* startByHand(executor, automationId)
						const { controller } = cluster.getRunEntry(run_id)
						void controller.fireAlarm(clockMs)
						yield* waitUntil(cut.silenced, "the parent to be cut")
						cut.speak()
						const [first] = controller.store.listForkBranches("fork")
						for (let alone = 0; alone < ticksAlone; alone += 1) {
							yield* Effect.promise(() =>
								cluster.getRunEntry(first?.branchId ?? "").controller.fireAlarm(tick()),
							)
						}
						expect(yield* takeUpFork(cluster, run_id, tick)).toMatchObject(
							ticksAlone === 0
								? { public_status: "succeeded", result: "branch branch" }
								: { public_status: "failed" },
						)
						expect(sent.toSorted()).toEqual(
							[...(ticksAlone === 0 ? ["left?ok"] : []), "right?ok", "seed"].map(
								(path) => `https://example.com/${path}`,
							),
						)
					}),
				{ client: cut.client, http },
			)
		},
	)

	it("starts no branch before the parent has stored what it waits for", async () => {
		const clockMs = 1_700_009_850_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_fork_order")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Fork order", {
			start: "fork",
			nodes: {
				fork: {
					type: "parallel",
					branches: {
						left: { type: "inline", start: "fetch" },
						right: { type: "inline", start: "fetch" },
					},
					then: { out: "done", error: null },
				},
				fetch: fetchPath("fetch", "ended"),
				ended: { type: "end", result: "branch" },
				done: { type: "end", result: "joined" },
			},
		})
		const order: Array<string> = []
		// Slow enough for a branch that has started to send its request first.
		const slowly = <A>(stored: string, write: Effect.Effect<A>) =>
			Effect.promise(
				() =>
					new Promise<void>((resolve) => {
						setTimeout(resolve, 100)
					}),
			).pipe(
				Effect.andThen(write),
				Effect.tap(() => Effect.sync(() => order.push(stored))),
			)
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (runId) => {
				const run = cluster.client.forRun(runId)
				return {
					...run,
					patchDetails: (patch) =>
						patch.position_json?.includes('"pending_join":{') === true
							? slowly("join", run.patchDetails(patch))
							: run.patchDetails(patch),
					openWait: (wait) => slowly("wait", run.openWait(wait)),
				}
			},
		}
		const http: WorkflowHttp["Service"] = {
			send: () =>
				Effect.sync(() => {
					order.push("branch")
					return { output: { status: 200, body: "ok" } }
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { store } = cluster.getRunEntry(run_id).controller
					yield* waitUntil(() => order.includes("branch"), "a branch to send its request")
					expect(order.slice(0, order.indexOf("branch"))).toEqual(["join", "wait"])
					yield* waitUntil(() => store.getRun()?.status === "completed", "the run to end")
				}),
			{ client, http },
		)
	})

	it("starts the branch of a resumed run that was cut before it started it", async () => {
		let clockMs = 1_700_009_900_000
		const tick = () => (clockMs += RECOVERY_TICK_INTERVAL_MS)
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cut_resume")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cut resume", {
			start: "seed",
			nodes: {
				seed: fetchPath("seed", "fork"),
				fork: {
					type: "parallel",
					branches: {
						only: { type: "inline", start: "first" },
						other: { type: "inline", start: "other" },
					},
					then: { out: "done", error: null },
				},
				first: fetchPath("first", "second"),
				other: fetchPath("other", "ended"),
				second: fetchPath("second", "ended"),
				ended: { type: "end", result: "branch" },
				done: { type: "end", result: "{{nodes.fork.output.only.result}}" },
			},
		})
		const sent: Array<string> = []
		let resumed = false
		const http: WorkflowHttp["Service"] = {
			send: ({ request }) =>
				Effect.suspend(() => {
					const path = request.url.slice("https://example.com/".length)
					sent.push(path)
					return path === "second" && !resumed
						? Effect.fail(
								WorkflowHttpRefused.make({
									error_type: "http_unavailable",
									message: "The request failed.",
									unrecoverable: false,
								}),
							)
						: Effect.succeed({ output: { status: 200, body: "ok" } })
				}),
		}
		const cut = silencingClient(
			cluster.client,
			(called, args) =>
				resumed &&
				called === "patchDetails" &&
				JSON.stringify(args[0] ?? null).includes(String.raw`{\"steps\":[{`),
		)
		cluster.setRunWrapper(cut.hold)
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					void controller.fireAlarm(clockMs)
					yield* waitUntil(() => sent.length === 4, "the branch to fail")
					expect(yield* takeUpFork(cluster, run_id, tick)).toMatchObject({
						public_status: "failed",
					})
					resumed = true
					yield* Effect.forkChild(
						executor.recoverRun({
							automation_id: automationId,
							workspace_id: WORKSPACE_ID,
							run_id,
						}),
					)
					yield* waitUntil(cut.silenced, "the resumed run to be cut")
					cut.speak()
					expect(yield* takeUpFork(cluster, automationRunId(automationId, 2), tick)).toMatchObject({
						public_status: "succeeded",
						result: "branch",
					})
					expect(sent.toSorted()).toEqual(["first", "other", "second", "second", "seed"])
				}),
			{ client: cut.client, http },
		)
	})

	type Node = AutomationGraph["nodes"][string]
	const fork = (
		branches: Extract<Node, { readonly type: "parallel" }>["branches"],
		out: string,
	): Node => ({ type: "parallel", branches, then: { out, error: null } })
	const inline = (start: string) => ({ type: "inline" as const, start })
	const childOfResume = AutomationId.make("auto_resume_child")
	const ended: Node = { type: "end", result: "branch" }
	const again: Node = {
		type: "if",
		cases: [
			{
				when: { all: [{ value: "{{nodes.seed.output.body}}", op: "equals", to: "seed" }] },
				then: "fork",
			},
		],
		else: "done",
		repeat: { exit: "case_1", max_attempts: 2, exhausted: "done" },
	}
	const resumes: ReadonlyArray<{
		readonly name: string
		readonly nodes: AutomationGraph["nodes"]
		readonly failsAt: ReadonlyArray<number>
		readonly sent: Readonly<Record<string, number>>
		/** the runs are stored as v0.0.9 stored them, without the branch a reused result came from */
		readonly v009?: true
		/** when the fork's kept results are erased: before the resumed run goes on, or once its drive is cut past the fork */
		readonly erased?: "at once" | "past the fork"
		/** the first run's delivery is deleted before the run that resumed it is resumed */
		readonly deleted?: true
		readonly result?: string
	}> = [
		{
			name: "takes the kept result of a branch whose own run was deleted",
			nodes: {
				fork: fork({ left: inline("fails"), right: inline("other") }, "done"),
				other: fetchPath("other", "told"),
				told: { type: "end", result: "kept" },
				done: { type: "end", result: "{{nodes.fork.output.right.result}}" },
			},
			failsAt: [1, 2],
			sent: { seed: 1, other: 1, fails: 3 },
			deleted: true,
			result: "kept",
		},
		{
			name: "goes on inside a fork within a branch",
			nodes: {
				fork: fork({ outer: inline("before"), other: inline("other") }, "done"),
				before: fetchPath("before", "inner"),
				inner: fork({ deep: inline("fails"), side: inline("side") }, "ended"),
				side: fetchPath("side", "ended"),
			},
			failsAt: [1],
			sent: { seed: 1, before: 1, other: 1, side: 1, fails: 2 },
		},
		{
			name: "resumes a resumed run that failed again",
			nodes: { fork: fork({ left: inline("fails"), right: inline("other") }, "done") },
			failsAt: [1, 2],
			sent: { seed: 1, other: 1, fails: 3 },
		},
		{
			name: "resumes a resumed run of v0.0.9",
			nodes: { fork: fork({ left: inline("fails"), right: inline("other") }, "done") },
			failsAt: [1, 2],
			sent: { seed: 1, other: 1, fails: 3 },
			v009: true,
		},
		{
			name: "goes on at a fork's second visit in a loop",
			nodes: {
				fork: fork({ left: inline("fails"), right: inline("other") }, "again"),
				again,
			},
			failsAt: [2],
			sent: { seed: 1, other: 2, fails: 3 },
		},
		{
			name: "keeps the result of a child automation beside the failed branch",
			nodes: {
				fork: fork({ left: inline("fails"), right: { automation_id: childOfResume } }, "done"),
			},
			failsAt: [1],
			sent: { seed: 1, child: 1, fails: 2 },
		},
		{
			name: "stops when the result of a child automation is erased after the resume",
			nodes: {
				fork: fork({ left: inline("fails"), right: { automation_id: childOfResume } }, "done"),
			},
			failsAt: [1],
			sent: { seed: 1, child: 1, fails: 1 },
			erased: "at once",
		},
		{
			name: "goes on past the fork when the result of a child automation is erased",
			nodes: {
				fork: fork({ left: inline("fails"), right: { automation_id: childOfResume } }, "cut"),
				cut: fetchPath("cut", "done"),
			},
			failsAt: [1],
			sent: { seed: 1, child: 1, fails: 2, cut: 2 },
			erased: "past the fork",
		},
	]
	it.each(resumes)(
		"$name without a finished step run twice",
		async ({ nodes, failsAt, sent: expected, v009, erased, deleted, result = "seed" }) => {
			let clockMs = 1_700_009_970_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_resume_once")
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Resume once", {
				start: "seed",
				nodes: {
					seed: fetchPath("seed", "fork"),
					other: fetchPath("other", "ended"),
					fails: fetchPath("fails", "ended"),
					ended,
					done: { type: "end", result: "{{nodes.seed.output.body}}" },
					...nodes,
				},
			})
			registerAutomation(cluster.getAutomationStore(childOfResume), childOfResume, "Child", {
				start: "child",
				nodes: { child: fetchPath("child", "ended"), ended },
			})
			const sent: Record<string, number> = {}
			const http: WorkflowHttp["Service"] = {
				send: ({ request }) =>
					Effect.suspend(() => {
						const path = request.url.slice("https://example.com/".length)
						const times = (sent[path] = (sent[path] ?? 0) + 1)
						if (path === "cut" && times === 1) {
							return Effect.never
						}
						return path === "fails" && failsAt.includes(times)
							? Effect.fail(
									WorkflowHttpRefused.make({
										error_type: "http_unavailable",
										message: "The request failed.",
										unrecoverable: false,
									}),
								)
							: Effect.succeed({
									output: {
										status: 200,
										body: path,
										// kept in storage, under the run that wrote it
										...(path === "seed" ? { rest: "x".repeat(3000) } : {}),
									},
								})
					}),
			}
			const stored = new Map<string, Schema.Json>()
			const outputs: WorkflowOutputs["Service"] = {
				put: ({ run_id, step, output }) =>
					Effect.sync(() => {
						const sha256 = Buffer.from(step).toString("hex").padStart(64, "0")
						stored.set(`${run_id}/${sha256}`, output)
						return { size_bytes: JSON.stringify(output).length, sha256 }
					}),
				find: () => Effect.succeed({ reference: null }),
				get: ({ run_id, reference }) =>
					Effect.sync(() => {
						const output = stored.get(`${run_id}/${reference.sha256}`)
						return { stored: output === undefined ? null : { output } }
					}),
				preview: () => Effect.succeed({}),
				eraseRun: () => Effect.succeed({}),
				eraseAutomation: () => Effect.succeed({}),
			}
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const outcomeOf = (runId: string) =>
							Effect.gen(function* () {
								const { controller } = cluster.getRunEntry(runId)
								const settled = () =>
									["completed", "failed"].includes(controller.store.getRun()?.status ?? "")
								for (let round = 0; round < 12 && !settled(); round += 1) {
									clockMs += 1000
									for (const run of cluster.runControllers()) {
										yield* Effect.promise(() => run.fireAlarm(clockMs))
									}
									yield* Effect.promise(
										() =>
											new Promise<void>((resolve) => {
												setTimeout(resolve, 30)
											}),
									)
								}
								return parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")
							})
						const eraseForkOutput = () => {
							const { store } = cluster.getRunEntry(automationRunId(automationId, 1)).controller
							const { steps } = parseRunProgress(store.getDetails().progress_json)
							expect(steps.at(-1)?.node).toBe("fork")
							store.patchDetails({
								recovery_json: "{}",
								progress_json: JSON.stringify({
									steps: steps.map(({ output, ...step }) =>
										step.node === "fork"
											? step
											: { ...step, ...(output === undefined ? {} : { output }) },
									),
								}),
							})
						}
						const first = automationRunId(automationId, 1)
						const eraseContents = (id: string): void =>
							cluster.getRunEntry(id).controller.store.eraseContents().forEach(eraseContents)
						let { run_id } = yield* startByHand(executor, automationId)
						for (const _failure of failsAt) {
							expect(yield* outcomeOf(run_id)).toMatchObject({ public_status: "failed" })
							if (deleted === true && run_id !== first) {
								eraseContents(first)
							}
							if (v009 === true) {
								const { store } = cluster.getRunEntry(run_id).controller
								const { steps, ...progress } = parseRunProgress(store.getDetails().progress_json)
								store.patchDetails({
									progress_json: JSON.stringify({
										...progress,
										steps: steps.map(({ branch_runs, ...step }) => ({
											...step,
											...(branch_runs === undefined || step.reused_branches !== undefined
												? {}
												: { branch_runs }),
										})),
									}),
								})
							}
							const resumed = yield* executor.recoverRun({
								automation_id: automationId,
								workspace_id: WORKSPACE_ID,
								run_id,
							})
							if (resumed.status !== "started") {
								throw new Error(`Expected the run to be resumed, not ${resumed.status}`)
							}
							run_id = resumed.run_id
						}
						if (erased === "past the fork") {
							for (let round = 0; round < 12 && sent["cut"] === undefined; round += 1) {
								clockMs += 1000
								for (const run of cluster.runControllers()) {
									void run.fireAlarm(clockMs)
								}
								yield* Effect.promise(
									() =>
										new Promise<void>((resolve) => {
											setTimeout(resolve, 30)
										}),
								)
							}
							expect(sent["cut"]).toBe(1)
							clockMs += RECOVERY_TICK_INTERVAL_MS
						}
						if (erased !== undefined) {
							eraseForkOutput()
						}
						expect(yield* outcomeOf(run_id)).toMatchObject(
							erased === "at once"
								? { public_status: "failed", error: { type: "workflow_output_erased" } }
								: { public_status: "succeeded", result },
						)
						expect(sent).toEqual(expected)
						expect(stored.size).toBe(1)
						eraseForkOutput()
						const child =
							nodes["fork"]?.type === "parallel" &&
							"automation_id" in (nodes["fork"].branches["right"] ?? {})
						expect(
							(yield* executor.findRecoverableStep({
								run_id: automationRunId(automationId, 1),
							})) === undefined,
						).toBe(child)
					}),
				{ http, outputs },
			)
		},
	)

	it("offers no resume when the run's deadline stopped a branch that had finished steps", async () => {
		let clockMs = 1_700_009_975_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_deadline_fork")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Deadline fork", {
			start: "fork",
			nodes: {
				fork: fork({ left: inline("fails"), right: inline("first") }, "done"),
				fails: fetchPath("fails", "ended"),
				first: fetchPath("first", "pause"),
				pause: { type: "wait", for: 86_400, then: { out: "ended" } },
				ended,
				done: ended,
			},
		})
		const http: WorkflowHttp["Service"] = {
			send: ({ request }) =>
				request.url.endsWith("fails")
					? Effect.fail(
							WorkflowHttpRefused.make({
								error_type: "http_unavailable",
								message: "The request failed.",
								unrecoverable: false,
							}),
						)
					: Effect.succeed({ output: { status: 200, body: "ok" } }),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					yield* Effect.promise(() => controller.fireAlarm(clockMs))
					const branches = () =>
						controller.store
							.listForkBranches("fork")
							.map(
								({ branchId }) => cluster.getRunEntry(branchId).controller.store.getRun()?.status,
							)
					yield* waitUntil(
						() => branches().includes("failed") && branches().includes("waiting"),
						"one branch to fail and the other to wait",
					)
					clockMs =
						parseRunPosition(controller.store.getDetails().position_json).execution_deadline ?? 0
					// the parent's alarm rings before the branch sees the deadline itself
					yield* Effect.promise(() => controller.fireAlarm(clockMs))
					yield* waitUntil(() => controller.store.getRun()?.status === "failed", "the run to end")
					expect(new Set(branches())).toEqual(new Set(["failed", "cancelled"]))
					expect(yield* executor.findRecoverableStep({ run_id })).toBeUndefined()
				}),
			{ http },
		)
	})

	it("repeats no finished branch when the deadline ended the fork after its branches", async () => {
		let clockMs = 1_700_009_976_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_deadline_joined")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Deadline", {
			start: "fork",
			nodes: {
				fork: fork({ left: inline("fails"), right: inline("first") }, "done"),
				fails: fetchPath("fails", "ended"),
				first: fetchPath("first", "ended"),
				ended,
				done: ended,
			},
		})
		const sent: Array<string> = []
		const parent = () => cluster.getRunEntry(automationRunId(automationId, 1)).controller.store
		const http: WorkflowHttp["Service"] = {
			send: ({ request }) =>
				Effect.gen(function* () {
					sent.push(request.url)
					if (sent.length > 2 || !request.url.endsWith("fails")) {
						return { output: { status: 200, body: "ok" } }
					}
					yield* waitUntil(
						() =>
							parent()
								.listForkBranches("fork")
								.some(({ status }) => status === "completed"),
						"the other branch to finish",
					)
					clockMs = parseRunPosition(parent().getDetails().position_json).execution_deadline ?? 0
					return yield* Effect.fail(
						WorkflowHttpRefused.make({
							error_type: "http_unavailable",
							message: "The request failed.",
							unrecoverable: false,
						}),
					)
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const first = yield* startByHand(executor, automationId)
					yield* Effect.promise(() =>
						cluster.getRunEntry(first.run_id).controller.fireAlarm(clockMs),
					)
					const tick = () => (clockMs += RECOVERY_TICK_INTERVAL_MS)
					expect(yield* takeUpFork(cluster, first.run_id, tick)).toMatchObject({
						error: { type: "workflow_deadline" },
					})
					const resumed = yield* executor.recoverRun({
						automation_id: automationId,
						workspace_id: WORKSPACE_ID,
						run_id: first.run_id,
					})
					expect(resumed.status).toBe("started")
					expect(
						yield* takeUpFork(cluster, automationRunId(automationId, 2), () => (clockMs += 1000)),
					).toMatchObject({
						public_status: "succeeded",
					})
					expect(sent.map((url) => url.slice("https://example.com/".length)).toSorted()).toEqual([
						"fails",
						"fails",
						"first",
					])
				}),
			{ http },
		)
	})

	const outputErased = {
		public_status: "failed",
		error: {
			type: "workflow_output_erased",
			message: 'The stored output of step "seed" was erased or is no longer kept.',
		},
	}
	it.each([
		{
			name: "goes on once the output can be read again",
			broken: 1,
			ended: { public_status: "succeeded", result: "seed" },
		},
		{
			name: "fails naming the step when the output stays unreadable",
			broken: 100,
			ended: {
				public_status: "failed",
				error: {
					type: "workflow_output_unavailable",
					message: 'The stored output of step "seed" could not be read.',
				},
			},
		},
		{
			name: "fails naming the step when the output was erased",
			broken: "erased" as const,
			ended: outputErased,
		},
		{
			name: "fails before a script that is given an erased output",
			broken: "erased" as const,
			done: { type: "code" as const, script: "return 1", then: { out: null, error: null } },
			ended: outputErased,
		},
		{
			name: "goes on when the erased output is read by no later step",
			broken: "erased" as const,
			done: { type: "end" as const, result: "{{nodes.seed.answer}}" },
			ended: { public_status: "succeeded", result: "out" },
		},
	])("a run that keeps a stored output $name", async ({ broken, done, ended: expected }) => {
		let clockMs = 1_700_009_980_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_unread_output")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Unread output", {
			start: "seed",
			nodes: {
				seed: fetchPath("seed", "pause"),
				pause: { type: "wait", for: 60, then: { out: "done" } },
				done: done ?? { type: "end", result: "{{nodes.seed.output.body}}" },
			},
		})
		let parked = false
		let reads = 0
		let stored: Schema.Json = null
		const outputs: WorkflowOutputs["Service"] = {
			put: ({ output }) =>
				Effect.sync(() => {
					stored = output
					return { size_bytes: 3000, sha256: "0".repeat(64) }
				}),
			find: () => Effect.succeed({ reference: null }),
			get: () =>
				Effect.gen(function* () {
					reads += parked ? 1 : 0
					if (parked && broken === "erased") {
						return { stored: null }
					}
					if (parked && reads <= Number(broken)) {
						return yield* Effect.fail(
							WorkflowOutputRefused.make({
								error_type: "workflow_output_unavailable",
								message: "The stored workflow output is unavailable.",
								unrecoverable: false,
							}),
						)
					}
					return { stored: { output: stored } }
				}),
			preview: () => Effect.succeed({}),
			eraseRun: () => Effect.succeed({}),
			eraseAutomation: () => Effect.succeed({}),
		}
		const http: WorkflowHttp["Service"] = {
			send: () => Effect.succeed({ output: { status: 200, body: "seed", rest: "x".repeat(3000) } }),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					yield* Effect.promise(() => controller.fireAlarm(clockMs))
					yield* waitUntil(() => controller.store.getRun()?.status === "waiting", "the run to wait")
					parked = true
					const settled = () =>
						["completed", "failed"].includes(controller.store.getRun()?.status ?? "")
					for (let round = 0; round < 6 && !settled(); round += 1) {
						clockMs += 61_000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						yield* Effect.promise(
							() =>
								new Promise<void>((resolve) => {
									setTimeout(resolve, 30)
								}),
						)
					}
					expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject(
						expected,
					)
				}),
			{ http, outputs },
		)
	})

	it("cancels the branches of a run that was cut while it forked", async () => {
		const clockMs = 1_700_009_950_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cancel_fork")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cancel fork", {
			start: "seed",
			nodes: {
				seed: fetchPath("seed", "fork"),
				fork: {
					type: "parallel",
					branches: {
						left: { type: "inline", start: "fetch" },
						right: { type: "inline", start: "fetch" },
					},
					then: { out: null, error: null },
				},
				fetch: fetchPath("fetch", "ended"),
				ended: { type: "end", result: "branch" },
			},
		})
		const cut = silencingClient(
			cluster.client,
			(method, args) => method === "patchDetails" && branchSetUp(args),
		)
		cluster.setRunWrapper(cut.hold)
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					void controller.fireAlarm(clockMs)
					yield* waitUntil(cut.silenced, "the parent to be cut")
					cut.speak()
					expect(yield* executor.requestCancel(run_id)).toEqual({ cancelled: true })
					expect(
						controller.store
							.listForkBranches("fork")
							.map(
								({ branchId }) => cluster.getRunEntry(branchId).controller.store.getRun()?.status,
							),
					).toEqual(["cancelled"])
				}),
			{
				client: cut.client,
				http: { send: () => Effect.succeed({ output: { status: 200, body: "ok" } }) },
			},
		)
	})

	it("leaves an action a cut piece had in flight to the recovery tick, which takes it up with a strike", async () => {
		let clockMs = 1_700_009_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cut_action")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cut action", {
			start: "fetch",
			nodes: {
				fetch: {
					type: "http",
					method: "GET",
					url: "https://example.com/issues",
					then: { out: "done", error: null, refused: null },
				},
				done: { type: "end", result: "fetched" },
			},
		})
		let sends = 0
		const http: WorkflowHttp["Service"] = {
			send: () =>
				Effect.sync(() => {
					sends += 1
					return { output: { status: 200, body: "ok" } }
				}),
		}
		// the piece's Worker is cut as soon as it has recorded the action it is about to send
		const cut = silencingClient(
			cluster.client,
			(method, args) =>
				method === "patchDetails" &&
				JSON.stringify(args[0] ?? null).includes(String.raw`\"in_flight\":{`),
		)
		cluster.setRunWrapper(cut.hold)

		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const started = yield* startByHand(executor, automationId)
					const runEntry = cluster.getRunEntry(started.run_id)
					const run = () => runEntry.controller.store.getRun()

					// the first piece never returns
					void runEntry.controller.fireAlarm(clockMs)
					yield* waitUntil(cut.silenced, "the piece to record its action and be cut")
					yield* waitUntil(() => sends === 1, "the action to be sent")

					// the platform rings the alarm whose invocation was cut again, and the ring
					// leaves the action as it stands
					cut.speak()
					clockMs += 2000
					yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))
					expect(sends).toBe(1)
					expect(run()).toMatchObject({ status: "running", strikeTimestamps: [] })

					// the run has been silent for its recovery interval
					clockMs += RECOVERY_TICK_INTERVAL_MS
					yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))
					expect(sends).toBe(2)
					expect(run()).toMatchObject({ status: "completed", strikeTimestamps: [clockMs] })
					expect(parseRunOutcome(run()?.outputsJson ?? "")).toMatchObject({
						public_status: "succeeded",
						result: "fetched",
					})
				}),
			{ http },
		)
	})

	it.each([
		["decision", "recordStep", ""],
		["guard", "patchDetails", "in_flight"],
		["check of a reply", "recordStep", ""],
	] as const)(
		"asks once for a %s when the run is cut after the answer",
		async (kind, on, saved) => {
			let clockMs = 1_700_009_900_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_cut_decision")
			const step: Record<typeof kind, AutomationGraph["nodes"][string]> = {
				decision: {
					type: "decide",
					input: "Printer on fire",
					question: { type: "yes_no", ask: "Is it urgent?" },
					then: { yes: "met", no: "other", unsure: "other", error: null },
				},
				guard: {
					type: "http",
					method: "GET",
					url: "https://example.com/issues",
					guard: { ask: "Only read issues." },
					then: { out: "met", error: null, refused: "other" },
				},
				"check of a reply": {
					type: "agent",
					agent: { type: "agent", id: "agnt_pieces", version: 1 },
					environment_id: "env_pieces",
					prompt: "Write the draft.",
					criteria: { checks: [{ name: "ready", ask: "Is it ready?" }], max_attempts: 1 },
					then: { done: "met", not_met: "other", needs_action: null, error: null },
				},
			}
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cut decision", {
				start: "ask",
				nodes: {
					ask: step[kind],
					met: { type: "end", result: "met" },
					other: { type: "end", result: "other" },
				},
			})
			// a second answer would be the opposite of the first
			let asked = 0
			const sure = () => (asked === 1 ? 0.97 : 0.01)
			const judgment: Judgment["Service"] = {
				ask: ({ question }) =>
					Effect.sync(() => {
						asked += 1
						const first = sure()
						return {
							probabilities:
								question.type === "choose" ? [first, (1 - first) / 2, (1 - first) / 2] : [first],
							input_tokens: 40,
						}
					}),
				askMany: () =>
					Effect.sync(() => {
						asked += 1
						return { probabilities: { ready: [sure()] }, input_tokens: 40 }
					}),
			}
			const harness: Harness["Service"] = {
				...noopHarness,
				runTurn: () =>
					Effect.succeed({
						thinking: null,
						text: "Draft",
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}),
			}
			const http: WorkflowHttp["Service"] = {
				send: () => Effect.succeed({ output: { status: 200, body: "ok" } }),
			}
			const cut = silencingClient(
				cluster.client,
				(method, args) =>
					asked > 0 && method === on && JSON.stringify(args[0] ?? null).includes(saved),
			)
			cluster.setRunWrapper(cut.hold)
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor, tenantMem }) =>
					Effect.gen(function* () {
						seedAgent(tenantMem, clockMs, "agnt_pieces", "env_pieces")
						const { run_id } = yield* startByHand(executor, automationId)
						const { controller, db } = cluster.getRunEntry(run_id)
						for (let ring = 0; ring < 20 && !cut.silenced(); ring += 1) {
							clockMs += 2000
							void controller.fireAlarm(clockMs)
							yield* Effect.promise(
								() =>
									new Promise<void>((resolve) => {
										setTimeout(resolve, 10)
									}),
							)
						}
						expect(cut.silenced()).toBe(true)
						cut.speak()
						clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
							public_status: "succeeded",
							result: "met",
						})
						expect(asked).toBe(1)
						expect(
							parseRunPosition(controller.store.getDetails().position_json),
						).not.toHaveProperty("decision")
						const counted = db
							.prepare(
								"SELECT json_extract(payload_json, '$.input_tokens') AS tokens FROM run_model_requests",
							)
							.all()
						expect(counted.map((row) => row["tokens"])).toEqual([40])
					}),
				{ client: cut.client, judgment, http, ...(kind === "check of a reply" ? { harness } : {}) },
			)
		},
	)

	it.each([
		["stops a revision that runs before its run has stored it", "revision"],
		["leaves another person's turn running after its own", "after"],
		["leaves another person's turn running that starts as it stops its own", "during"],
		["stops a revision that starts as it stops the turn before", "revision during"],
	] as const)("a cancel of an agent step %s", async (_, next) => {
		const revision = next.startsWith("revision")
		const during = next.endsWith("during")
		const clockMs = 1_700_008_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cancel_turn")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cancel turn", {
			start: "ask",
			nodes: {
				ask: {
					type: "agent",
					agent: { type: "agent", id: "agnt_own", version: 1 },
					environment_id: "env_own",
					prompt: "From the run",
					then: { done: null, needs_action: null, error: null },
				},
			},
		})
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: ({ turn }) =>
				Effect.promise(async () => {
					await gates[turn - 1]?.promise
					return {
						thinking: null,
						text: `Answer ${turn}`,
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor, runner, sessionMem, tenantMem }) =>
				Effect.gen(function* () {
					seedAgent(tenantMem, clockMs, "agnt_own", "env_own")
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					yield* Effect.promise(() => controller.fireAlarm(clockMs))
					const sent = parseRunPosition(controller.store.getDetails().position_json).active_session
					expect(sent?.turn).toBe(1)
					const session_id = SessionId.make(sent?.session_id ?? "")
					const session = sessionMem.storeFor(session_id)
					const endFirstTurn = () => {
						gates[0]?.resolve()
						return waitUntil(
							() => session.getState().turn === 2 || session.getState().status === "idle",
							"the first turn to end",
						)
					}
					const sendNext = runner.sendUserMessage({
						session_id,
						workspace_id: WORKSPACE_ID,
						text: "Next",
						...(revision ? { event_id: `workflow-revision/${run_id}/ask/1` } : { actor: "bob" }),
					})
					if (during) {
						const interrupt = runner.sendUserInterrupt
						vi.spyOn(runner, "sendUserInterrupt").mockImplementationOnce((input) =>
							endFirstTurn().pipe(
								Effect.andThen(revision ? sendNext : Effect.void),
								Effect.andThen(interrupt(input)),
							),
						)
					} else {
						yield* endFirstTurn()
					}
					if (!during || !revision) {
						yield* sendNext
					}
					expect(session.getState()).toMatchObject({
						status: "running",
						turn: during ? 1 : 2,
					})
					yield* executor.requestCancel(run_id)
					expect(controller.store.getRun()?.status).toBe("cancelled")
					expect(session.getState().turn).toBe(2)
					expect(
						session.listEvents({ types: ["user.interrupt"] }).data.map(({ turn }) => turn),
					).toEqual(revision ? [2] : [])
					gates[1]?.resolve()
				}),
			{ harness },
		)
	})

	it("stops a revision that is sent after the cancel looked for the step's turn", async () => {
		let clockMs = 1_700_008_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_late_revision")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Late", {
			start: "ask",
			nodes: {
				ask: {
					type: "agent",
					agent: { type: "agent", id: "agnt_own", version: 1 },
					environment_id: "env_own",
					prompt: "From the run",
					criteria: { checks: [{ name: "ready", ask: "Is it ready?" }], max_attempts: 2 },
					then: { done: null, not_met: null, needs_action: null, error: null },
				},
			},
		})
		const gate = Promise.withResolvers<void>()
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: ({ turn }) =>
				Effect.promise(async () => {
					if (turn > 1) {
						await gate.promise
					}
					return {
						thinking: null,
						text: `Answer ${turn}`,
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}
				}),
		}
		const judgment: Judgment["Service"] = {
			ask: () => Effect.die("Unexpected question"),
			askMany: () => Effect.succeed({ probabilities: { ready: [0.05] } }),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor, runner, sessionMem, tenantMem }) =>
				Effect.gen(function* () {
					seedAgent(tenantMem, clockMs, "agnt_own", "env_own")
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					const send = runner.sendUserMessage
					const sent: Array<SessionId> = []
					vi.spyOn(runner, "sendUserMessage").mockImplementation((input) => {
						sent.push(input.session_id)
						return executor.requestCancel(run_id).pipe(
							// An interrupt is named by its millisecond, and this clock stands still.
							Effect.tap(() => Effect.sync(() => (clockMs += 1))),
							Effect.andThen(send(input)),
						)
					})
					for (let piece = 0; piece < 20 && sent.length === 0; piece += 1) {
						clockMs += 2000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						yield* Effect.sleep("10 millis")
					}
					expect(sent).toHaveLength(1)
					expect(controller.store.getRun()?.status).toBe("cancelled")
					const session = sessionMem.storeFor(sent[0] ?? "")
					expect(session.getState().turn).toBe(2)
					expect(
						session.listEvents({ types: ["user.interrupt"] }).data.map(({ turn }) => turn),
					).toContain(2)
					gate.resolve()
				}),
			{ harness, judgment },
		)
	})

	it.each([
		["an agent step", "a piece", true],
		["an agent step", "a background drive", false],
		["a batch item", "a piece", true],
		["a batch item", "a background drive", false],
		["a revision", "a background drive", false],
		["an agent step that ends its run", "a piece", true],
		["an agent step that ends its run", "a background drive", false],
	] as const)(
		"stops the turn of %s that %s was sending when the run is cancelled, and starts no other",
		async (step, _, pieces) => {
			let clockMs = 1_700_008_500_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces })
			const automationId = AutomationId.make("auto_cancel_sending")
			const agent = {
				agent: { type: "agent", id: "agnt_own", version: 1 },
				environment_id: "env_own",
				prompt: "From the run",
			} as const
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Sending", {
				start: "ask",
				nodes: {
					ask:
						step === "a batch item"
							? {
									type: "batch",
									...agent,
									items: "{{trigger.body.list}}",
									concurrency: 2,
									then: { out: null, error: null },
								}
							: step === "an agent step that ends its run"
								? { type: "agent", ...agent }
								: {
										type: "agent",
										...agent,
										criteria: { checks: [{ name: "ready", ask: "Is it ready?" }], max_attempts: 2 },
										then: { done: null, not_met: null, needs_action: null, error: null },
									},
				},
			})
			const last = step === "a revision" ? 2 : 1
			const gate = Promise.withResolvers<void>()
			const harness: Harness["Service"] = {
				...noopHarness,
				runTurn: ({ turn }) =>
					Effect.promise(async () => {
						if (turn === last) {
							await gate.promise
						}
						return {
							thinking: null,
							text: `Answer ${turn}`,
							stop_reason: { type: "end_turn" as const },
							input_tokens: 1,
							output_tokens: 1,
						}
					}),
			}
			const judgment: Judgment["Service"] = {
				ask: () => Effect.die("Unexpected question"),
				askMany: () => Effect.succeed({ probabilities: { ready: [0.05] } }),
			}
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor, runner, sessionMem, tenantMem }) =>
					Effect.gen(function* () {
						seedAgent(tenantMem, clockMs, "agnt_own", "env_own")
						const sent: Array<SessionId> = []
						let runId = ""
						let cancelled = false
						let looked = false
						const interrupt = runner.sendUserInterrupt
						vi.spyOn(runner, "sendUserInterrupt").mockImplementation((input) => {
							looked = true
							clockMs += 1
							return interrupt(input)
						})
						// The cancel comes while the message is on its way, and has time to look for a turn before it arrives.
						const whileCancelled = <A>(sessionId: SessionId, send: Effect.Effect<A>) =>
							Effect.gen(function* () {
								sent.push(sessionId)
								if (sent.length === 1) {
									yield* waitUntil(() => runId !== "", "the run to start")
									yield* Effect.forkDetach(
										executor.requestCancel(runId).pipe(
											Effect.tap(() =>
												Effect.sync(() => {
													cancelled = true
												}),
											),
										),
									)
									for (let wait = 0; wait < 20 && !looked && !cancelled; wait += 1) {
										yield* Effect.sleep("5 millis")
									}
								}
								const result = yield* send
								yield* Effect.sleep("20 millis")
								return result
							}).pipe(Effect.uninterruptible)
						if (step === "a revision") {
							const send = runner.sendUserMessage
							vi.spyOn(runner, "sendUserMessage").mockImplementation((input) =>
								whileCancelled(input.session_id, send(input)),
							)
						} else {
							const send = runner.sendInitialMessages
							vi.spyOn(runner, "sendInitialMessages").mockImplementation((input) =>
								whileCancelled(input.session_id, send(input)),
							)
						}
						runId = (yield* startByHand(executor, automationId, '{"list":["one","two"]}')).run_id
						const { controller } = cluster.getRunEntry(runId)
						for (let ring = 0; ring < 50 && !cancelled; ring += 1) {
							if (pieces && sent.length === 0) {
								clockMs += 2000
								void controller.fireAlarm(clockMs)
							}
							yield* Effect.sleep("20 millis")
						}
						yield* Effect.sleep("50 millis")
						expect(controller.store.getRun()?.status).toBe("cancelled")
						expect(sent).toHaveLength(1)
						const session = sessionMem.storeFor(sent[0] ?? "")
						expect(session.getState().turn).toBe(last)
						expect(
							session.listEvents({ types: ["user.interrupt"] }).data.map(({ turn }) => turn),
						).toContain(last)
						gate.resolve()
					}),
				{ harness, judgment },
			)
		},
	)

	it("does not take the turn of a trigger's event for the step's, when the run is cut before it sends its prompt", async () => {
		let clockMs = 1_700_008_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_event_only")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Event", {
			start: "ask",
			nodes: {
				ask: {
					type: "agent",
					agent: { type: "agent", id: "agnt_own", version: 1 },
					environment_id: "env_own",
					prompt: "From the run",
					then: { done: "done", needs_action: null, error: null },
				},
				done: { type: "end", result: "{{nodes.ask.output.text}}" },
			},
		})
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: () =>
				Effect.succeed({
					thinking: null,
					text: "Answer to the event",
					stop_reason: { type: "end_turn" as const },
					input_tokens: 1,
					output_tokens: 1,
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor, runner, tenantMem }) =>
				Effect.gen(function* () {
					seedAgent(tenantMem, clockMs, "agnt_own", "env_own")
					const { directory } = tenantMem.service
					yield* directory.createWorkspace({
						id: WORKSPACE_ID,
						name: "Own",
						description: "",
						metadata_json: "{}",
					})
					const { run_id } = yield* startByHand(executor, automationId, "{}", {
						source: "linear",
						event: "Issue.create",
						issue_id: "issue-1",
					})
					const { controller } = cluster.getRunEntry(run_id)
					// Another message took the session's first turn, so the two are sent one by one, and it is cut between.
					let cut = false
					vi.spyOn(runner, "sendInitialMessages").mockImplementationOnce((input) =>
						Effect.gen(function* () {
							expect(input.messages).toHaveLength(2)
							yield* runner.sendUserMessage({
								session_id: input.session_id,
								workspace_id: input.workspace_id,
								text: input.messages[0]?.text ?? "",
								event_id: submittedSessionEventId(input.session_id, "evt_initial_0"),
							})
							cut = true
							return yield* Effect.never
						}),
					)
					void controller.fireAlarm(clockMs)
					yield* waitUntil(() => cut, "the piece to be cut")
					yield* directory.updateWorkspace({
						id: WORKSPACE_ID,
						name: null,
						description: null,
						metadata_json: null,
						admission: { paused: true, reason: "" },
					})
					for (
						let piece = 0;
						piece < 5 && controller.store.getRun()?.status === "running";
						piece += 1
					) {
						clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
						yield* Effect.promise(() => controller.fireAlarm(clockMs))
						yield* Effect.sleep("10 millis")
					}
					expect(controller.store.getRun()?.outputsJson).not.toContain("Answer to the event")
					expect(parseRunProgress(controller.store.getDetails().progress_json).steps).toMatchObject(
						[{ node: "ask", exit: "error", error: { type: "workspace_paused" } }],
					)
				}),
			{ harness },
		)
	})

	it.each([
		["an agent step", "its workspace is paused"],
		["an agent step", "its run's budget is spent"],
		["a batch item", "its workspace is paused"],
		["a batch item", "its run's budget is spent"],
	] as const)(
		"keeps the turn %s sent when the run is cut before it stores it and then %s",
		async (step, then) => {
			const kind = step === "an agent step" ? "agent" : "batch"
			let clockMs = 1_700_008_500_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_cut_then_refused")
			const agent = {
				agent: { type: "agent", id: "agnt_own", version: 1 },
				environment_id: "env_own",
				prompt: "From the run",
			} as const
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cut", {
				start: "ask",
				run_budget_micro_usd: 1000,
				nodes: {
					ask:
						kind === "agent"
							? { type: "agent", ...agent, then: { done: "done", needs_action: null, error: null } }
							: {
									type: "batch",
									...agent,
									items: "{{trigger.body.list}}",
									then: { out: "done", error: null },
								},
					done: {
						type: "end",
						result:
							kind === "agent" ? "{{nodes.ask.output.text}}" : "{{nodes.ask.output.done}} done",
					},
				},
			})
			const gate = Promise.withResolvers<void>()
			let turns = 0
			const harness: Harness["Service"] = {
				...noopHarness,
				runTurn: () =>
					Effect.promise(async () => {
						turns += 1
						await gate.promise
						return {
							thinking: null,
							text: "Answer",
							stop_reason: { type: "end_turn" as const },
							input_tokens: 1,
							output_tokens: 1,
						}
					}),
			}
			// The first piece is cut at the call that would store the turn it sent.
			let cut = false
			cluster.setRunWrapper((run) => {
				let silent = false
				const stop = Effect.suspend(() => {
					cut = true
					silent = true
					return Effect.never
				})
				return new Proxy(run, {
					get: (object, key) => {
						const value = object[key as keyof AutomationRunObjectShape]
						if (typeof value !== "function") {
							return value
						}
						if (silent) {
							return () => Effect.never
						}
						if (cut) {
							return value
						}
						if (key === "putBatchItem") {
							return () => stop
						}
						if (key === "patchDetails") {
							return (details: Parameters<typeof object.patchDetails>[0]) =>
								JSON.stringify(details).includes(String.raw`\"active_session\":{`)
									? stop
									: object.patchDetails(details)
						}
						return value
					},
				})
			})
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor, tenantMem }) =>
					Effect.gen(function* () {
						seedAgent(tenantMem, clockMs, "agnt_own", "env_own")
						const { directory } = tenantMem.service
						yield* directory.createWorkspace({
							id: WORKSPACE_ID,
							name: "Own",
							description: "",
							metadata_json: "{}",
						})
						const { run_id } = yield* startByHand(executor, automationId, '{"list":["one"]}')
						const { controller } = cluster.getRunEntry(run_id)
						void controller.fireAlarm(clockMs)
						yield* waitUntil(() => cut && turns === 1, "the piece to be cut")
						const position = parseRunPosition(controller.store.getDetails().position_json)
						expect(position.active_session ?? null).toBeNull()
						expect(controller.store.listBatchItems({ node: "ask", visit: 1, limit: 1 })).toEqual([])
						if (then === "its workspace is paused") {
							yield* directory.updateWorkspace({
								id: WORKSPACE_ID,
								name: null,
								description: null,
								metadata_json: null,
								admission: { paused: true, reason: "" },
							})
						} else {
							controller.store.reportBudgetSpend({
								payer_id: "another_step",
								spent_micro_usd: 1000,
								unpriced_requests: 0,
							})
						}
						const ring = Effect.promise(() => {
							clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
							return controller.fireAlarm(clockMs)
						})
						yield* ring
						expect(controller.store.getRun()?.status).toBe("running")
						gate.resolve()
						for (
							let piece = 0;
							piece < 5 && controller.store.getRun()?.status === "running";
							piece += 1
						) {
							yield* Effect.sleep("10 millis")
							yield* ring
						}
						expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
							public_status: "succeeded",
							result: kind === "agent" ? "Answer" : "1 done",
						})
						expect(turns).toBe(1)
					}),
				{ harness },
			)
		},
	)

	it("ends an agent step whose turn is over while another person's next turn runs", async () => {
		let clockMs = 1_700_008_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_own_turn")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Own turn", {
			start: "ask",
			nodes: {
				ask: {
					type: "agent",
					agent: { type: "agent", id: "agnt_own", version: 1 },
					environment_id: "env_own",
					prompt: "From the run",
					timeout: 60,
					then: { done: "done", needs_action: null, error: null },
				},
				done: { type: "end", result: "{{nodes.ask.output.text}}" },
			},
		})
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: ({ turn }) =>
				Effect.promise(async () => {
					await gates[turn - 1]?.promise
					return {
						thinking: null,
						text: `Answer ${turn}`,
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor, runner, sessionMem, tenantMem }) =>
				Effect.gen(function* () {
					seedAgent(tenantMem, clockMs, "agnt_own", "env_own")
					const { run_id } = yield* startByHand(executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					const drive = Effect.promise(() => controller.fireAlarm(clockMs))
					yield* drive
					const sent = parseRunPosition(controller.store.getDetails().position_json).active_session
					const session_id = SessionId.make(sent?.session_id ?? "")
					const session = sessionMem.storeFor(session_id)
					expect(session.getState()).toMatchObject({ status: "running", turn: 1 })
					yield* runner.sendUserMessage({
						session_id,
						workspace_id: WORKSPACE_ID,
						text: "Note from Bob",
						actor: "bob",
					})
					gates[0]?.resolve()
					yield* waitUntil(() => session.getState().turn === 2, "Bob's turn")
					clockMs += 5000
					yield* drive
					expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
						public_status: "succeeded",
						result: "Answer 1",
					})
					expect(session.getState()).toMatchObject({ status: "running", turn: 2 })
					gates[1]?.resolve()
				}),
			{ harness },
		)
	})

	/**
	 * An automation with one slot whose run's every piece is cut mid-action, taken to the tick
	 * before its third strike. `strikeOut` rings that tick.
	 */
	const withRunAboutToStrikeOut = (
		name: string,
		body: (run: {
			readonly cluster: ReturnType<typeof makeSharedAutomationCluster>
			readonly executor: AutomationRunExecutor["Service"]
			readonly entry: SharedRunEntry
			readonly activeRuns: () => number
			readonly startAnother: () => Effect.Effect<{ readonly status: string }>
			readonly advance: (ms: number) => number
		}) => Effect.Effect<void>,
	) => {
		let clockMs = 1_700_011_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make(`auto_${name}`)
		const store = cluster.getAutomationStore(automationId)
		const graph: AutomationGraph = {
			start: "fetch",
			nodes: {
				fetch: {
					type: "http",
					method: "GET",
					url: "https://example.com/issues",
					then: { out: "done", error: null, refused: null },
				},
				done: { type: "end", result: "fetched" },
			},
		}
		registerAutomation(store, automationId, name, graph)
		store.upsertConfig({
			automationId,
			tenantId: WORKSPACE_ID,
			name,
			status: "active",
			graphJson: JSON.stringify(graph),
			maxConcurrency: 1,
		})
		const http: WorkflowHttp["Service"] = {
			send: () => Effect.succeed({ output: { status: 200, body: "ok" } }),
		}
		// every piece's Worker is cut as soon as it has recorded the action it is about to send
		const cut = silencingClient(
			cluster.client,
			(method, args) =>
				method === "patchDetails" &&
				JSON.stringify(args[0] ?? null).includes(String.raw`\"in_flight\":{`),
		)
		cluster.setRunWrapper(cut.hold)
		return Effect.runPromise(
			withVirtualClock(
				Effect.gen(function* () {
					const iso = yield* makeIsolatedExecutor(cluster.layer, () => clockMs, undefined, http)
					cluster.setDriver(iso.executor)
					try {
						const startAnother = () =>
							iso.executor.startRun({
								automation_id: automationId,
								workspace_id: WORKSPACE_ID,
								trigger_type: "manual",
							})
						const started = yield* startAnother()
						if (started.status !== "started") {
							throw new Error("Expected run to start")
						}
						const entry = cluster.getRunEntry(started.run_id)
						void entry.controller.fireAlarm(clockMs)
						yield* waitUntil(cut.silenced, "the piece to record its action and be cut")
						// the ring after the cut leaves the action as it stands
						cut.speak()
						clockMs += 2000
						yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
						// two recovery ticks find the run silent, and the pieces they drive are cut at once
						cluster.setRunWrapper(unreachable)
						for (const strikes of [1, 2]) {
							clockMs += RECOVERY_TICK_INTERVAL_MS
							void entry.controller.fireAlarm(clockMs)
							yield* waitUntil(
								() => entry.controller.store.getRun()?.strikeTimestamps.length === strikes,
								`strike ${strikes}`,
							)
						}
						expect(entry.controller.store.getRun()?.status).toBe("running")
						expect(yield* startAnother()).toMatchObject({ status: "at_capacity" })
						yield* body({
							cluster,
							executor: iso.executor,
							entry,
							activeRuns: () => store.activeRunCount(),
							startAnother,
							advance: (ms) => {
								clockMs += ms
								return clockMs
							},
						})
					} finally {
						cluster.setDriver(undefined)
						yield* iso.close()
					}
				}),
				() => clockMs,
			),
		).finally(() => cluster.close())
	}

	it("settles a run its third strike fails, giving its slot back to the automation", async () => {
		await withRunAboutToStrikeOut("struck_out", ({ entry, activeRuns, startAnother, advance }) =>
			Effect.gen(function* () {
				yield* Effect.promise(() => entry.controller.fireAlarm(advance(RECOVERY_TICK_INTERVAL_MS)))
				const run = entry.controller.store.getRun()
				expect(run?.status).toBe("failed")
				expect(parseRunOutcome(run?.outputsJson ?? "")).toMatchObject({
					public_status: "failed",
					error: { type: "recovery_exhausted" },
				})
				expect(
					parseRunPosition(entry.controller.store.getDetails().position_json).public_status,
				).toBe("failed")
				expect(activeRuns()).toBe(0)
				expect(entry.listAlarmJobs().map((job) => job.job_id)).not.toContain(RUN_RECOVERY_JOB_ID)
				expect(yield* startAnother()).toMatchObject({ status: "started" })
			}),
		)
	})

	it("settles a struck-out run at a later ring when the first settle failed", async () => {
		await withRunAboutToStrikeOut(
			"struck_out_retry",
			({ cluster, executor, entry, activeRuns, advance }) =>
				Effect.gen(function* () {
					let settles = 0
					cluster.setDriver({
						...executor,
						settleExhaustedRun: (input) =>
							Effect.suspend(() => {
								settles += 1
								return settles === 1
									? Effect.die(new Error("settle cut"))
									: executor.settleExhaustedRun(input)
							}),
					})
					yield* Effect.promise(() =>
						entry.controller.fireAlarm(advance(RECOVERY_TICK_INTERVAL_MS)),
					)
					expect(entry.controller.store.getRun()?.status).toBe("failed")
					expect(activeRuns()).toBe(1)
					const retryAt = entry.listAlarmJobs().find((job) => job.job_id === RUN_RECOVERY_JOB_ID)
					if (retryAt === undefined) {
						throw new Error("Expected the settle to be retried")
					}

					yield* Effect.promise(() =>
						entry.controller.fireAlarm(advance(retryAt.due_at - advance(0))),
					)
					expect(settles).toBe(2)
					expect(activeRuns()).toBe(0)
					expect(parseRunOutcome(entry.controller.store.getRun()?.outputsJson ?? "")).toMatchObject(
						{ public_status: "failed", error: { type: "recovery_exhausted" } },
					)
				}),
		)
	})

	it("counts two runs that settle at the same moment", async () => {
		const clockMs = 1_700_012_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_count_together")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Count", {
			start: "done",
			nodes: { done: { type: "end", result: "ok" } },
		})
		// A read takes long enough for the other run's settlement to read the same totals.
		const client: AutomationClientService = {
			...cluster.client,
			forAutomation: (id) => {
				const object = cluster.client.forAutomation(id)
				return {
					...object,
					getPollingCursor: (key) => Effect.tap(object.getPollingCursor(key), Effect.sleep(50)),
				}
			},
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const runs = yield* Effect.forEach([1, 2], () => startByHand(executor, automationId), {
						concurrency: "unbounded",
					})
					yield* waitUntil(
						() =>
							runs.every(({ run_id }) => {
								const { controller, listAlarmJobs } = cluster.getRunEntry(run_id)
								return (
									controller.store.getRun()?.status === "completed" && listAlarmJobs().length === 0
								)
							}),
						"both runs to settle",
					)
					const stats = yield* readAutomationStats(cluster.client.forAutomation(automationId))
					expect(stats.workflow_usage).toEqual({ metered_runs: 2, steps: 2, tool_calls: 0 })
				}),
			{ client },
		)
	})

	it("counts the steps of a run stopped before it goes on", async () => {
		const clockMs = 1_700_012_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_count_stopped")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Count", {
			start: "hold",
			nodes: {
				hold: { type: "wait", for: 600, then: { out: "last" } },
				last: { type: "wait", for: 600, then: { out: null } },
			},
		})
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { store } = cluster.getRunEntry(run_id).controller
					yield* waitUntil(() => store.getRun()?.status === "waiting", "the run to wait")
					yield* executor.resumeAfterWait({
						runId: run_id,
						waitId: "hold",
						resolution: "elapsed",
						timedOut: true,
					})
					yield* waitUntil(
						() => parseRunProgress(store.getDetails().progress_json).steps.length === 1,
						"the first step",
					)
					yield* executor.requestCancel(run_id)
					const stats = yield* readAutomationStats(cluster.client.forAutomation(automationId))
					expect(stats.workflow_usage).toEqual({ metered_runs: 1, steps: 1, tool_calls: 0 })
				}),
		)
	})

	it("cancels a run while the object of a path it joined is out of reach", async () => {
		const clockMs = 1_700_012_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_cancel_unread_path")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Cancel", {
			start: "outer",
			nodes: {
				outer: {
					type: "parallel",
					branches: {
						left: { type: "inline", start: "inner" },
						right: { type: "inline", start: "right" },
					},
					then: { out: "hold", error: null },
				},
				inner: {
					type: "parallel",
					branches: {
						one: { type: "inline", start: "one" },
						two: { type: "inline", start: "two" },
					},
					then: { out: null, error: null },
				},
				one: { type: "end", result: "one" },
				two: { type: "end", result: "two" },
				right: { type: "end", result: "right" },
				hold: { type: "wait", for: 600, then: { out: null } },
			},
		})
		let ended = false
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (id) => {
				const run = cluster.client.forRun(id)
				return {
					...run,
					getDetails: () =>
						Effect.suspend(() =>
							ended && id.startsWith("wfbranch_")
								? Effect.die(new Error("object unreachable"))
								: run.getDetails(),
						),
				}
			},
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { store } = cluster.getRunEntry(run_id).controller
					yield* waitUntil(
						() =>
							store.getRun()?.status === "waiting" &&
							parseRunProgress(store.getDetails().progress_json).steps.length === 1,
						"the run to wait after its join",
					)
					ended = true
					yield* executor.requestCancel(run_id)
					expect(store.getRun()?.status).toBe("cancelled")
					const stats = yield* readAutomationStats(cluster.client.forAutomation(automationId))
					// the outer fork and one step of each of its paths
					expect(stats.workflow_usage).toMatchObject({ metered_runs: 1, steps: 3 })
				}),
			{ client },
		)
	})

	for (const cut of ["releasing its slot", "counting it", "clearing its settlement"] as const) {
		it(`settles an ended run from its alarm when ${cut} failed, and counts it once`, async () => {
			let clockMs = 1_700_013_000_000
			const cluster = makeSharedAutomationCluster(() => clockMs)
			const automationId = AutomationId.make("auto_cut_settle")
			const store = cluster.getAutomationStore(automationId)
			registerAutomation(store, automationId, "Cut settle", {
				start: "done",
				nodes: { done: { type: "end", result: "ok" } },
			})
			let cuts = 0
			const failOnce = <A>(when: typeof cut, effect: Effect.Effect<A>) =>
				Effect.suspend(() => {
					if (when !== cut || cuts > 0) {
						return effect
					}
					cuts += 1
					return Effect.die(new Error("object unreachable"))
				})
			const cutClient: AutomationClientService = {
				forAutomation: (id) => {
					const stub = cluster.client.forAutomation(id)
					return {
						...stub,
						releaseRun: (runId, status) =>
							failOnce("releasing its slot", stub.releaseRun(runId, status)),
						countRun: (...args) => failOnce("counting it", stub.countRun(...args)),
					}
				},
				forRun: (runId) => {
					const run = cluster.client.forRun(runId)
					return { ...run, settled: () => failOnce("clearing its settlement", run.settled()) }
				},
			}
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const started = yield* startByHand(executor, automationId)
						const entry = cluster.getRunEntry(started.run_id)
						yield* waitUntil(() => cuts === 1, "the settle to be cut")
						expect(entry.controller.store.getRun()?.status).toBe("completed")
						expect(entry.listAlarmJobs().map((job) => job.job_id)).toEqual([RUN_SETTLE_JOB_ID])

						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
						expect(entry.controller.store.getRun()?.status).toBe("completed")
						expect(entry.listAlarmJobs()).toEqual([])
						expect(store.activeRunCount()).toBe(0)
						const stats = yield* readAutomationStats(cluster.client.forAutomation(automationId))
						expect(stats.workflow_usage).toMatchObject({ steps: 1 })
					}),
				{ client: cutClient },
			)
		})
	}

	const withEndedRun = async (
		id: string,
		wrap: (run: AutomationRunObjectShape) => AutomationRunObjectShape,
		body: (input: {
			readonly executor: AutomationRunExecutor["Service"]
			readonly store: AutomationStore
			readonly runId: string
			readonly entry: ReturnType<ReturnType<typeof makeSharedAutomationCluster>["getRunEntry"]>
		}) => Effect.Effect<void>,
	): Promise<void> => {
		const clockMs = 1_700_013_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make(id)
		const store = cluster.getAutomationStore(automationId)
		registerAutomation(store, automationId, id, {
			start: "done",
			nodes: { done: { type: "end", result: "ok" } },
		})
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const started = yield* startByHand(executor, automationId)
					const entry = cluster.getRunEntry(started.run_id)
					yield* waitUntil(() => store.activeRunCount() === 0, "the run to end")
					yield* body({
						executor,
						store,
						runId: started.run_id,
						entry,
					})
				}),
			{
				client: {
					...cluster.client,
					forRun: (runId) => wrap(cluster.client.forRun(runId)),
				},
			},
		)
	}

	it("leaves an automation on when a settlement that already paused it is delivered again", async () => {
		await withEndedRun(
			"auto_paused_once",
			(run) => run,
			({ executor, store, runId }) =>
				Effect.gen(function* () {
					const deliver = executor.settleRun({
						runId,
						settlement: { public_status: "failed", pause_reason: "agent_unavailable" },
					})
					yield* deliver
					const paused = store.getConfig()
					expect([paused?.status, store.getDetails().pause_reason]).toEqual([
						"paused",
						"agent_unavailable",
					])
					if (paused === null) {
						throw new Error("Expected the automation")
					}
					store.upsertConfig({ ...paused, status: "active" })
					store.patchDetails({ pause_reason: null })

					yield* deliver
					expect([store.getConfig()?.status, store.getDetails().pause_reason]).toEqual([
						"active",
						null,
					])
				}),
		)
	})

	it("retries a failed run event delivery at its original occurrence time and skips late subscribers", async () => {
		let clockMs = 1_700_013_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_followed")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Followed", {
			start: "done",
			nodes: { done: { type: "end", result: "ok" } },
		})
		const sent: Array<string> = []
		const attempts: Array<number> = []
		const events: Array<WebhookEventPublication> = []
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor, tenantMem }) =>
				Effect.gen(function* () {
					// a follower not indexed yet is asked about every event
					tenantMem.storeFor(WORKSPACE_ID).recordListingRows(
						[
							makeAutomationListingRow({
								id: "auto_follower",
								name: "Follower",
								workspace_id: WORKSPACE_ID,
								created_at: clockMs,
								revision: 1,
								agent_id: null,
								status: 0,
							}),
						],
						[],
					)
					const run = cluster.getRunEntry((yield* startByHand(executor, automationId)).run_id)
					yield* waitUntil(() => attempts.length === 1, "the first try")
					const finished = run.controller.store.getRun()?.finishedAt
					clockMs += 60_000
					const tenants = tenantMem.service
					const id = WebhookId.make("whe_late")
					yield* tenants.forTenant(WORKSPACE_ID).createWebhookEndpoint({
						id,
						workspace_id: WORKSPACE_ID,
						url: "https://receiver.example.test/callback",
						description: "Late subscriber",
						event_types: "automation_run.succeeded",
						secret_salt: "0123456789abcdef0123456789abcdef",
						now_ms: clockMs,
					})
					yield* tenants.directory.registerWebhookDirectory(id, WORKSPACE_ID)
					clockMs += 3_600_000
					yield* Effect.promise(() => run.controller.fireAlarm(clockMs))
					expect(sent).toEqual(["automation_run.succeeded"])
					expect(run.listAlarmJobs()).toEqual([])
					yield* Effect.gen(function* () {
						const deliveries = yield* WebhookDeliveryStore
						const digest = yield* Digest.Digest
						for (const event of events) {
							yield* enqueueWebhookSubscriber(event, id, buildWebhookEventEnvelopeJson(event), {
								tenants,
								deliveries,
								digest,
							})
						}
						expect((yield* deliveries.listDeliveries(id, { limit: 10 })).data).toEqual([])
					}).pipe(
						Effect.provide([
							makeWebhooksTestSupport(tenantMem.layer, { autoDrain: false }).layer,
							Digest.layerWebCrypto,
						]),
						Effect.orDie,
					)
					expect(events.map((event) => event.occurred_at)).toEqual([finished, finished])
					expect(events[0]?.event_id).toEqual(events[1]?.event_id)
					expect(attempts).toEqual([finished, finished])
				}),
			{
				webhooks: {
					publish: (event) =>
						Effect.sync(() => {
							if (event.event_type === "automation_run.succeeded") {
								events.push(event)
							}
						}),
				},
				client: {
					...cluster.client,
					dispatchPlatform: ({ event }) =>
						Effect.sync(() => {
							attempts.push(event.occurredAt)
							if (attempts.length === 1) {
								throw new Error("offline")
							}
							sent.push(event.eventType)
						}),
				},
			},
		)
	})

	it("tells the parent of a failed run before it pauses the run's Automation, and pauses it later", async () => {
		let clockMs = 1_700_014_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const childId = AutomationId.make("auto_pausing_child")
		const parentId = AutomationId.make("auto_waiting_parent")
		const childStore = cluster.getAutomationStore(childId)
		registerAutomation(childStore, childId, "Child", {
			start: "hold",
			nodes: {
				hold: {
					type: "approve",
					message: "Go?",
					timeout: 60,
					then: { approved: null, declined: null, timed_out: null },
				},
			},
		})
		registerAutomation(cluster.getAutomationStore(parentId), parentId, "Parent", {
			start: "sub",
			nodes: {
				sub: {
					type: "run",
					automation_id: childId,
					timeout: 300,
					then: { out: "done", error: "failed" },
				},
				done: { type: "end", result: "child-ended" },
				failed: { type: "end", result: "child-failed" },
			},
		})
		// An Automation object of the release before answers no release and has no `pauseAfterRun`.
		let updated = false
		const client: AutomationClient["Service"] = {
			...cluster.client,
			forAutomation: (id) => {
				const object = cluster.client.forAutomation(id)
				return {
					...object,
					releaseRun: (...args) =>
						Effect.map(object.releaseRun(...args), (released) =>
							updated ? released : (undefined as unknown as boolean),
						),
					pauseAfterRun: (...args) =>
						Effect.suspend(() =>
							updated
								? object.pauseAfterRun(...args)
								: Effect.die(new ObjectUpdating({ method: "pauseAfterRun" })),
						),
				}
			},
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const started = yield* startByHand(executor, parentId)
					const runId = automationRunId(childId, 1)
					const child = cluster.getRunEntry(runId)
					const parent = cluster.getRunEntry(started.run_id)
					yield* waitUntil(
						() => child.controller.store.getRun()?.status === "waiting",
						"the child to wait",
					)
					// the child's agent became unavailable: its run ends and its Automation has to pause
					yield* cluster.client.forRun(runId).endRun({
						status: "failed",
						outputsJson: JSON.stringify({
							public_status: "failed",
							error: { type: "agent_unavailable", message: "The agent is gone." },
						}),
						error: "The agent is gone.",
						positionJson: "{}",
						settlement: {
							public_status: "failed",
							pause_reason: "agent_unavailable",
							usage: { steps: 1, tool_calls: 0 },
						},
					})
					const ring = Effect.suspend(() => {
						clockMs += 3_600_000
						return Effect.promise(() => child.controller.fireAlarm(clockMs).catch(() => undefined))
					})
					yield* ring
					yield* waitUntil(
						() => parent.controller.store.getRun()?.status === "completed",
						"the parent to go on",
					)
					expect(parseRunOutcome(parent.controller.store.getRun()?.outputsJson ?? "")?.result).toBe(
						"child-failed",
					)
					expect(childStore.getConfig()?.status).toBe("active")

					yield* ring
					updated = true
					yield* ring
					expect([childStore.getConfig()?.status, childStore.getDetails().pause_reason]).toEqual([
						"paused",
						"agent_unavailable",
					])
					expect(child.listAlarmJobs()).toEqual([])
					// a settlement delivered three times counts its run at most once
					const stats = yield* readAutomationStats(cluster.client.forAutomation(childId))
					expect(stats.workflow_usage?.steps ?? 0).toBeLessThanOrEqual(1)
				}),
			{ client },
		)
	})

	it("finishes a run while its workspace cannot list it", async () => {
		const clockMs = 1_700_013_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const id = AutomationId.make("auto_unlisted")
		registerAutomation(cluster.getAutomationStore(id), id, "Unlisted", {
			start: "done",
			nodes: { done: { type: "end", result: "ok" } },
		})
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor, tenantMem }) =>
				Effect.gen(function* () {
					vi.spyOn(tenantMem.storeFor(WORKSPACE_ID), "recordListingRows").mockImplementation(() => {
						throw new Error("Reset")
					})
					const { store } = cluster.getRunEntry(
						(yield* startByHand(executor, id)).run_id,
					).controller
					yield* waitUntil(() => store.getRun()?.status === "completed", "the run to end")
					expect(parseRunOutcome(store.getRun()?.outputsJson ?? "")?.result).toBe("ok")
				}),
		)
	})

	it("answers a cancel with cancelled when another cancel ended the run first", async () => {
		const clockMs = 1_700_013_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const id = AutomationId.make("auto_cancelled_first")
		registerAutomation(cluster.getAutomationStore(id), id, "Cancelled first", {
			start: "ask",
			nodes: {
				ask: {
					type: "approve",
					message: "Go on?",
					timeout: 60,
					then: { approved: null, declined: null, timed_out: null },
				},
			},
		})
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, id)
					const { store } = cluster.getRunEntry(run_id).controller
					yield* waitUntil(() => store.getRun()?.status === "waiting", "the run to wait")
					expect(yield* executor.requestCancel(run_id)).toEqual({ cancelled: true })
					expect(store.getRun()?.status).toBe("cancelled")
				}),
			{
				client: {
					...cluster.client,
					forRun: (runId) => {
						const run = cluster.client.forRun(runId)
						return {
							...run,
							endRun: (input) => Effect.andThen(run.endRun(input), run.endRun(input)),
						}
					},
				},
			},
		)
	})

	it("keeps the outcome of a run that ended while a cancel was on its way", async () => {
		let stale = false
		await withEndedRun(
			"auto_late_cancel",
			(run) => ({
				...run,
				// the cancel read the run just before it ended
				getRun: () =>
					Effect.map(run.getRun(), (meta) =>
						stale && meta !== null ? { ...meta, status: "running" as const } : meta,
					),
			}),
			({ executor, runId, entry }) =>
				Effect.gen(function* () {
					const ended = entry.controller.store.getRun()
					const position = entry.controller.store.getDetails().position_json
					expect(ended?.status).toBe("completed")
					stale = true
					expect(yield* executor.requestCancel(runId)).toEqual({ cancelled: false })
					expect(entry.controller.store.getRun()).toEqual(ended)
					expect(entry.controller.store.getDetails().position_json).toBe(position)
				}),
		)
	})

	const withStarts = async (
		id: string,
		body: (input: {
			readonly store: AutomationStore
			readonly start: (
				how: Pick<StartAutomationRunInput, "trigger_type" | "scheduled_at">,
			) => Effect.Effect<StartAutomationRunResult>
			readonly poll: () => Effect.Effect<unknown>
			/** makes the next run object unreachable */
			readonly cutInit: () => void
			/** makes the next save of the poll's cursor fail */
			readonly cutCursor: () => void
			readonly advance: (ms: number) => void
		}) => Effect.Effect<void>,
		http?: WorkflowHttp["Service"],
	): Promise<void> => {
		let clockMs = 1_700_020_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make(id)
		const store = cluster.getAutomationStore(automationId)
		store.upsertConfig({
			automationId,
			tenantId: WORKSPACE_ID,
			name: id,
			status: "active",
			graphJson: JSON.stringify({
				start: "done",
				nodes: { done: { type: "end", result: "ok" } },
			} satisfies AutomationGraph),
			maxConcurrency: 1,
		})
		store.patchDetails({ revision: 1 })
		let initCuts = 0
		let cursorCuts = 0
		const cutOr = <A>(cut: boolean, effect: Effect.Effect<A>) =>
			cut ? Effect.die(new Error("object unreachable")) : effect
		const client: AutomationClientService = {
			forAutomation: (automation) => {
				const stub = cluster.client.forAutomation(automation)
				return {
					...stub,
					setPollingCursor: (key, value, revision) =>
						Effect.suspend(() =>
							cutOr(
								value.includes("problem") && cursorCuts-- > 0,
								stub.setPollingCursor(key, value, revision),
							),
						),
				}
			},
			forRun: (runId) => {
				const run = cluster.client.forRun(runId)
				return {
					...run,
					initRun: (input) => Effect.suspend(() => cutOr(initCuts-- > 0, run.initRun(input))),
				}
			},
		}
		const pollingJson = JSON.stringify({
			url: "https://example.com/items",
			every_seconds: 60,
			cursor_parameter: "after",
		})
		if (http !== undefined) {
			store.patchDetails({ polling_json: pollingJson })
		}
		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const iso = yield* makeIsolatedExecutor(
							Layer.succeed(AutomationClient, client),
							() => clockMs,
							undefined,
							http,
						)
						try {
							yield* body({
								store,
								start: (how) =>
									iso.executor.startRun({
										automation_id: automationId,
										workspace_id: WORKSPACE_ID,
										...how,
									}),
								poll: () =>
									iso.executor.pollAutomation({
										automationId,
										workspaceId: WORKSPACE_ID,
										status: "active",
										pollingJson,
										scheduledAt: clockMs,
									}),
								cutInit: () => {
									initCuts = 1
								},
								cutCursor: () => {
									cursorCuts = 1
								},
								advance: (ms) => {
									clockMs += ms
								},
							})
						} finally {
							yield* iso.close()
						}
					}),
					() => clockMs,
				),
			)
		} finally {
			cluster.close()
		}
	}

	it("starts a slot whose first start failed as the same run, once", async () => {
		await withStarts("auto_retry_slot", ({ store, start, cutInit }) =>
			Effect.gen(function* () {
				const slot = { trigger_type: "schedule" as const, scheduled_at: 1_700_020_000_000 }
				cutInit()
				expect(Exit.isFailure(yield* Effect.exit(start(slot)))).toBe(true)
				expect(store.activeRunCount()).toBe(0)
				const started = yield* start(slot)
				expect(started).toMatchObject({ status: "started", run_number: 1 })
				expect(yield* start(slot)).toMatchObject({ status: "duplicate" })
			}),
		)
	})

	it("refuses a torn publication on an older Automation until its version is recorded", async () => {
		const now = () => 1_700_020_000_000
		const cluster = makeSharedAutomationCluster(now)
		const id = AutomationId.make("auto_old_start")
		const store = cluster.getAutomationStore(id)
		registerAutomation(store, id, "First", { start: "done", nodes: { done: { type: "end" } } }, 1)
		const first = store.getConfig()
		if (first === null) {
			throw new Error("Missing automation")
		}
		store.recordVersion({
			...store.getDetails(),
			name: first.name,
			graph_json: first.graphJson,
			version: 1,
		})
		const object = cluster.client.forAutomation(id)
		const admit = vi.fn(object.admitRun)
		const config = { ...first, name: "Second" }
		const details = vi.fn(object.getDetails).mockImplementationOnce(() =>
			Effect.sync(() => {
				store.upsertConfig({ ...first, maxConcurrency: 2 })
				return store.getDetails()
			}),
		)
		const client = {
			...cluster.client,
			forAutomation: () => ({
				...object,
				getRecord: () => Effect.die(new ObjectUpdating({ method: "getRecord" })),
				getDetails: details,
				admitRun: admit,
			}),
		}
		await withExecutor(
			cluster,
			now,
			({ executor }) =>
				Effect.gen(function* () {
					const start = startByHand(executor, id)
					expect((yield* Effect.exit(start))._tag).toBe("Failure")
					store.upsertConfig(config)
					expect((yield* Effect.exit(start))._tag).toBe("Failure")
					store.patchDetails({ revision: 2, text: "Second prompt" })
					expect((yield* Effect.exit(start))._tag).toBe("Failure")
					expect(admit).not.toHaveBeenCalled()
					store.recordVersion({
						...store.getDetails(),
						name: config.name,
						graph_json: config.graphJson,
						version: 2,
					})
					const started = yield* start
					const run = cluster.getRunEntry(started.run_id).controller.store
					expect(parseRunTrigger(run.getRun()?.triggerJson ?? "")).toMatchObject({
						automation_revision: 2,
						automation_name: "Second",
						text: "Second prompt",
					})
				}),
			{ client },
		)
	})

	it.each(["reading", "admitting", "empty", "schedule"] as const)(
		"discards a replaced alarm while %s",
		async (stage) => {
			const now = () => 1_700_020_000_000
			const cluster = makeSharedAutomationCluster(now)
			const automationId = AutomationId.make("auto_stale_tick")
			const store = cluster.getAutomationStore(automationId)
			const pollingJson = JSON.stringify({ url: "https://example.com/items", every_seconds: 60 })
			const scheduleJson = JSON.stringify({ type: "once", at: now() })
			const definition = (name: string) => ({
				name,
				description: null,
				agent_id: "",
				agent_version: 0,
				environment_id: "",
				text: "",
				schedule_json: stage === "schedule" ? scheduleJson : null,
				polling_json: stage !== "schedule" && name === "before" ? pollingJson : null,
				platform_config_json: null,
				session_inputs_json: "{}",
				graph_json: JSON.stringify({
					start: "done",
					nodes: { done: { type: "end", result: name } },
				}),
			})
			store.create({
				automationId,
				workspace: WORKSPACE_ID,
				parentSessionId: null,
				scheduleCron: null,
				metadata: "{}",
				definition: definition("before"),
				marks: {},
			})
			const replace = () => {
				store.publishRevision({
					workspace: WORKSPACE_ID,
					revision: 1,
					definition: definition("after"),
					scheduleCron: null,
					allowArchived: false,
				})
				store.setPollingCursor(POLL_STATE_KEY, "new cursor")
			}
			const tick = {
				automationId,
				workspaceId: WORKSPACE_ID,
				status: "active" as const,
				scheduledAt: now(),
				revision: 1,
			}
			await withExecutor(
				cluster,
				now,
				({ executor, tenantMem }) =>
					Effect.gen(function* () {
						if (stage === "admitting" || stage === "schedule") {
							vi.spyOn(tenantMem.service, "workspacePaused").mockImplementationOnce(() => {
								replace()
								return Effect.succeed(false)
							})
						}
						if (stage === "schedule") {
							const fire = fireScheduleTick(executor.startRun)
							const rearm = yield* fire({ ...tick, scheduleJson })
							expect(store.getDetails().runs_count).toBe(0)
							expect(rearm).toMatchObject({ type: "arm", scheduledAt: now() })
							for (let n = 0; n < 2; n++) {
								expect(yield* fire({ ...tick, revision: 2, scheduleJson })).toEqual({
									type: "exhausted",
								})
							}
							expect(store.getDetails().runs_count).toBe(1)
						} else {
							yield* executor.pollAutomation({ ...tick, pollingJson })
							expect(store.getDetails().runs_count).toBe(0)
						}
						expect(store.getDetails().revision).toBe(2)
						expect(store.getPollingCursor(POLL_STATE_KEY)).toBe("new cursor")
					}),
				{
					http: {
						send: () =>
							Effect.sync(() => {
								if (stage !== "admitting") {
									replace()
								}
								return {
									output: {
										status: 200,
										headers: [],
										body: { items: stage === "empty" ? [] : [{ id: "old" }], cursor: "next" },
									},
								}
							}),
					},
				},
			)
		},
	)
	it("starts from one revision when a new one is published during the workspace check", async () => {
		const now = () => 1_700_020_000_000
		const cluster = makeSharedAutomationCluster(now)
		const automationId = AutomationId.make("auto_revision_during_start")
		const store = cluster.getAutomationStore(automationId)
		const definition = (name: string) => ({
			name,
			text: `Prompt for ${name}`,
			graph_json: JSON.stringify({
				start: "done",
				nodes: { done: { type: "end", result: name } },
			} satisfies AutomationGraph),
			agent_id: "",
			agent_version: 0,
			environment_id: "",
			description: null,
			schedule_json: null,
			polling_json: null,
			platform_config_json: null,
			session_inputs_json: "{}",
		})
		store.create({
			automationId,
			workspace: WORKSPACE_ID,
			parentSessionId: null,
			scheduleCron: null,
			metadata: "{}",
			definition: definition("First"),
			marks: {},
		})
		await withExecutor(cluster, now, ({ executor, tenantMem }) =>
			Effect.gen(function* () {
				vi.spyOn(tenantMem.service, "workspacePaused").mockImplementationOnce(() => {
					store.publishRevision({
						workspace: WORKSPACE_ID,
						revision: 1,
						scheduleCron: null,
						allowArchived: false,
						definition: definition("Second"),
					})
					return Effect.succeed(false)
				})
				const started = yield* startByHand(executor, automationId)
				expect(store.getDetails().revision).toBe(2)
				const run = cluster.getRunEntry(started.run_id).controller.store
				const meta = run.getRun()
				const revision = run.getDetails().automation_version
				const saved = store.getVersion(revision)
				expect(saved).not.toBeNull()
				expect(parseRunTrigger(meta?.triggerJson ?? "")).toMatchObject({
					automation_revision: revision,
					automation_name: saved?.name,
					text: saved?.text,
				})
				expect(meta?.graphJson).toBe(saved?.graph_json)
			}),
		)
	})

	it.each([true, false])(
		"keeps the slot when the run was stored but its reply was lost (readable: %s)",
		async (readable) => {
			const now = () => 1_700_020_000_000
			const cluster = makeSharedAutomationCluster(now)
			const automationId = AutomationId.make("auto_lost_init")
			const store = cluster.getAutomationStore(automationId)
			registerAutomation(
				store,
				automationId,
				"Lost reply",
				{
					start: "done",
					nodes: { done: { type: "end", result: "ok" } },
				},
				1,
			)
			const runId = automationRunId(automationId, 1)
			const lostReply = new Error("lost reply")
			const client: AutomationClientService = {
				...cluster.client,
				forRun: (id) => {
					const run = cluster.client.forRun(id)
					return {
						...run,
						initRun: (input) => Effect.andThen(run.initRun(input), Effect.die(lostReply)),
						getRun: () => (readable ? run.getRun() : Effect.die(new Error("unreachable"))),
					}
				},
			}
			await withExecutor(
				cluster,
				now,
				({ executor }) =>
					Effect.gen(function* () {
						const start = (scheduled_at: number) =>
							executor.startRun({
								automation_id: automationId,
								workspace_id: WORKSPACE_ID,
								trigger_type: "schedule",
								scheduled_at,
							})
						const first = yield* Effect.exit(start(now()))
						expect(first).toEqual(Exit.die(lostReply))
						const entry = cluster.getRunEntry(runId)
						expect(entry.controller.store.getRun()?.status).toBe("running")
						expect(entry.scheduledAlarmAt()).not.toBeNull()
						expect(store.activeRunCount()).toBe(1)
						expect(yield* start(now() + 60_000)).toMatchObject({ status: "at_capacity" })
						if (readable) {
							expect(yield* start(now())).toEqual({ status: "duplicate", run_id: runId })
						}
					}),
				{ client },
			)
		},
	)

	it.each([
		{ object: "stores a run with its details", old: false },
		{ object: "of the release before never got the details", old: true },
	])("a start cut once its run exists: a run object that $object", async ({ old }) => {
		let clockMs = 1_700_012_500_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cut_start")
		const store = cluster.getAutomationStore(automationId)
		registerAutomation(store, automationId, "Cut start", {
			start: "seed",
			nodes: {
				seed: {
					type: "http",
					method: "GET",
					url: "https://example.com/seed",
					then: { out: "check", error: null },
				},
				check: {
					type: "http",
					method: "GET",
					url: "https://example.com/check",
					then: { out: "order", error: null },
				},
				order: {
					type: "http",
					method: "POST",
					url: "https://example.com/orders",
					body: "{{nodes.seed.output.body}}",
					then: { out: "done", error: null },
				},
				done: { type: "end", result: "ordered" },
			},
		})
		store.patchDetails({ revision: 3 })
		const sent: Array<unknown> = []
		const http: WorkflowHttp["Service"] = {
			send: ({ request }) =>
				Effect.suspend(() => {
					sent.push(request.body ?? request.url)
					return sent.length === 2
						? Effect.fail(
								WorkflowHttpRefused.make({
									error_type: "http_unavailable",
									message: "The request failed.",
									unrecoverable: false,
								}),
							)
						: Effect.succeed({ output: { status: 200, body: "seeded" } })
				}),
		}
		let cut = false
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (runId) => {
				const run = cluster.client.forRun(runId)
				return {
					...run,
					initRun: ({ details, ...input }) =>
						Effect.tap(
							run.initRun(old || details === undefined ? input : { ...input, details }),
							() => (cut ? Effect.die(new Error("the Worker is gone")) : Effect.void),
						),
				}
			},
		}
		const failed = automationRunId(automationId, 1)
		const resumed = automationRunId(automationId, 2)
		const run = (id: string) => cluster.getRunEntry(id).controller
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					yield* startByHand(executor, automationId)
					yield* Effect.promise(() => run(failed).fireAlarm(clockMs))
					yield* waitUntil(() => run(failed).store.getRun()?.status === "failed", "the first run")
					cut = true
					const resume = executor.recoverRun({
						automation_id: automationId,
						workspace_id: WORKSPACE_ID,
						run_id: failed,
					})
					expect(Exit.isFailure(yield* Effect.exit(resume))).toBe(true)
					const ended = () => run(resumed).store.getRun()?.finishedAt !== null
					for (let tick = 0; tick < 3 && !ended(); tick += 1) {
						clockMs += RECOVERY_TICK_INTERVAL_MS
						yield* Effect.promise(() => run(resumed).fireAlarm(clockMs))
					}
					yield* waitUntil(ended, "the resumed run to end")
					expect(parseRunOutcome(run(resumed).store.getRun()?.outputsJson ?? "")).toMatchObject(
						old
							? { public_status: "failed", error: { type: "recovery_exhausted" } }
							: { public_status: "succeeded", result: "ordered" },
					)
					const read = ["https://example.com/seed", "https://example.com/check"]
					expect(sent).toEqual([...read, ...(old ? [] : [read[1], "seeded"])])
					expect(run(resumed).store.getDetails().automation_version).toBe(old ? 1 : 3)
					expect(store.activeRunCount()).toBe(0)
				}),
			{ client, http },
		)
	})

	it("frees the slot of a start that was cut before its run object had it", async () => {
		await withStarts("auto_cut_start", ({ store, start, advance }) =>
			Effect.gen(function* () {
				expect(store.admitRun({ slotId: "cut" })).toMatchObject({ admitted: true })
				expect(yield* start({ trigger_type: "manual" })).toMatchObject({ status: "at_capacity" })
				advance(ADMISSION_CHECK_INTERVAL_MS)
				expect(yield* start({ trigger_type: "manual" })).toMatchObject({ status: "started" })
			}),
		)
	})

	it("never names a run that does not exist, and starts a cut slot's run when it is due", async () => {
		await withStarts("auto_cut_slot", ({ store, start, advance }) =>
			Effect.gen(function* () {
				const slot = { trigger_type: "manual" as const, slot_id: "command" }
				expect(store.admitRun({ slotId: "command" })).toMatchObject({ admitted: true })
				expect(yield* start(slot)).toMatchObject({ status: "starting" })
				advance(ADMISSION_CHECK_INTERVAL_MS)
				const started = yield* start(slot)
				expect(started).toMatchObject({ status: "started", run_number: 1 })
				expect(yield* start(slot)).toEqual({
					status: "duplicate",
					run_id: started.status === "started" ? started.run_id : "",
				})
			}),
		)
	})

	it("starts one run for a poll page whose cursor could not be saved or whose run's start was cut", async () => {
		const body = { items: [{ id: 1 }], cursor: "page_1" }
		await withStarts(
			"auto_poll_cut",
			({ store, poll, cutCursor, cutInit, advance }) =>
				Effect.gen(function* () {
					cutInit()
					yield* poll()
					advance(60_000)
					cutCursor()
					expect(Exit.isFailure(yield* Effect.exit(poll()))).toBe(true)
					yield* poll()
					expect(store.getDetails().runs_count).toBe(1)
				}),
			{ send: () => Effect.succeed({ output: { status: 200, headers: [], body } }) },
		)
	})

	it.each([
		[
			"a parallel path",
			"Path left, step check: The request failed. The request was GET example.com.",
		],
		[
			"a path whose Session cannot open",
			"Path left, step ask: The automation's agent or pinned agent version is not available.",
		],
		[
			"a child run",
			"Child run arun_auto_told_child_1 failed at step check: The request failed. The request was GET example.com.",
		],
		[
			"an error inside Checkfu",
			"The run stopped because of an error inside Checkfu. Check what its last step did, then rerun it.",
		],
	] as const)("tells which step failed after %s", async (kind, message) => {
		const clockMs = 1_700_008_500_000
		const cannotOpen = kind === "a path whose Session cannot open"
		const inPath = cannotOpen || kind === "a parallel path"
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const check = {
			type: "http",
			method: "GET",
			url: "https://example.com/check",
			then: { out: null, error: null },
		} as const
		const childId = AutomationId.make("auto_told_child")
		registerAutomation(cluster.getAutomationStore(childId), childId, "Child", {
			start: "check",
			nodes: { check },
		})
		const automationId = AutomationId.make("auto_told")
		const then = { out: "done", error: null }
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Told", {
			start: "work",
			nodes: {
				work: inPath
					? {
							type: "parallel",
							branches: {
								left: { type: "inline", start: cannotOpen ? "ask" : "check" },
								right: { type: "inline", start: "fine" },
							},
							then,
						}
					: { type: "run", automation_id: childId, timeout: 300, then },
				...(inPath ? { fine: { type: "end", result: "fine" } } : {}),
				...(cannotOpen ? { ask: { type: "agent", prompt: "Hello" } } : inPath ? { check } : {}),
				done: { type: "end", result: "ok" },
			},
		})
		const http: WorkflowHttp["Service"] = {
			send: () =>
				Effect.fail(
					WorkflowHttpRefused.make({
						error_type: "http_unavailable",
						message: "The request failed.",
						unrecoverable: false,
					}),
				),
		}
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (runId) => ({
				...cluster.client.forRun(runId),
				...(kind === "an error inside Checkfu"
					? {
							claimDispatch: () => Effect.die(new TypeError("reading 'position_json'")),
							openWait: () => Effect.die(new TypeError("reading 'position_json'")),
						}
					: {}),
			}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { store } = cluster.getRunEntry(run_id).controller
					yield* waitUntil(() => store.getRun()?.status === "failed", "the run to fail")
					expect(parseRunOutcome(store.getRun()?.outputsJson ?? "")?.error?.message).toBe(message)
					if (inPath) {
						const { branch_steps } = parseRunProgress(store.getDetails().progress_json)
						const failed = Object.values(branch_steps ?? {}).map((steps) => steps.at(-1)?.error)
						expect(failed.filter((error) => error !== undefined)).toHaveLength(1)
					}
				}),
			{ client, http },
		)
	})

	it.each([
		"a child run",
		"an unreadable child run",
		"a parallel path",
		"an old parallel path",
	] as const)("goes on after a step error over the stored limit in %s", async (kind) => {
		const clockMs = 1_700_008_600_000
		const inPath = kind === "a parallel path" || kind === "an old parallel path"
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const check = {
			type: "http",
			method: "GET",
			url: "https://example.com/check",
			then: { out: null, error: null },
		} as const
		const childId = AutomationId.make("auto_long_child")
		registerAutomation(cluster.getAutomationStore(childId), childId, "Child", {
			start: "check",
			nodes: { check },
		})
		const automationId = AutomationId.make("auto_long")
		const then = { out: null, error: "ask" }
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Long", {
			start: "work",
			nodes: {
				work: inPath
					? {
							type: "parallel",
							branches: {
								left: { type: "inline", start: "check" },
								right: { type: "inline", start: "fine" },
							},
							then,
						}
					: { type: "run", automation_id: childId, timeout: 300, then },
				...(inPath ? { check, fine: { type: "end" } } : {}),
				ask: {
					type: "approve",
					message: "Go on?",
					then: { approved: "done", declined: null, timed_out: null },
				},
				done: { type: "end", result: "ok" },
			},
		})
		const http: WorkflowHttp["Service"] = {
			send: () =>
				Effect.fail(
					WorkflowHttpRefused.make({
						error_type: "http_unavailable",
						// the names added to it take it over the limit
						message: "\u{1F600}".repeat(inPath ? 2021 : 2045),
						unrecoverable: false,
					}),
				),
		}
		const client: AutomationClientService = {
			...cluster.client,
			forRun: (runId) => {
				const run = cluster.client.forRun(runId)
				// what the record of a failed child or path holds in place of its own
				const held =
					kind === "an unreadable child run" && runId.startsWith("arun_auto_long_child")
						? "{"
						: kind === "an old parallel path" && runId.startsWith("wfbranch_")
							? JSON.stringify({
									steps: [
										{
											node: "check",
											type: "http",
											exit: "error",
											error: { type: "http_unavailable", message: "x".repeat(5000) },
										},
									],
								})
							: undefined
				return held === undefined
					? run
					: {
							...run,
							getDetails: () =>
								Effect.zipWith(run.getRun(), run.getDetails(), (meta, details) =>
									meta?.status === "failed" ? { ...details, progress_json: held } : details,
								),
						}
			},
		}
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const { store } = cluster.getRunEntry(run_id).controller
					const waitId = () =>
						parseRunPosition(store.getDetails().position_json).active_wait?.wait_id
					yield* waitUntil(() => waitId() !== undefined, "the error exit's approval")
					const wait = waitId() ?? ""
					yield* client.forRun(run_id).resolveWait(wait, "{}")
					yield* executor.resumeAfterWait({
						runId: run_id,
						waitId: wait,
						resolution: "approved",
						timedOut: false,
					})
					yield* waitUntil(() => store.getRun()?.status === "completed", "the run to end")
					const [work] = parseRunProgress(store.getDetails().progress_json).steps
					expect(work?.error?.message.length).toBeLessThanOrEqual(4096)
					expect(work?.error?.message.isWellFormed()).toBe(true)
				}),
			{ client, http },
		)
	})

	it("resumes a failed run once when requests arrive together or are cut before the new run exists or is recorded", async () => {
		const automationId = AutomationId.make("auto_resume_once")
		let clockMs = 1_700_020_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const store = cluster.getAutomationStore(automationId)
		registerAutomation(store, automationId, "Announce an article", {
			start: "check",
			nodes: {
				check: {
					type: "http",
					method: "GET",
					url: "https://publisher.example.com/articles/42",
					then: { out: "announce", error: null },
				},
				announce: {
					type: "http",
					method: "POST",
					url: "https://publisher.example.com/announcements",
					then: { out: null, error: null },
				},
			},
		})
		const sent: Array<string> = []
		let recordCuts = 0
		let createCuts = 0
		const client: AutomationClientService = {
			forAutomation: cluster.client.forAutomation,
			forRun: (runId) => {
				const stub = cluster.client.forRun(runId)
				return {
					...stub,
					getDetails: () => Effect.andThen(Effect.sleep("1 millis"), stub.getDetails()),
					// a killed object neither answers nor cleans up
					initRun: (run) =>
						Effect.suspend(() => (createCuts-- > 0 ? Effect.never : stub.initRun(run))),
					patchDetails: (patch) =>
						Effect.suspend(() =>
							patch.recovery_json?.includes("recovery_run_id") === true && recordCuts-- > 0
								? Effect.die(new Error("object unreachable"))
								: stub.patchDetails(patch),
						),
				}
			},
		}
		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const { executor, close } = yield* makeIsolatedExecutor(
							Layer.succeed(AutomationClient, client),
							() => clockMs,
							undefined,
							{
								send: ({ request: { method } }) =>
									Effect.suspend(() => {
										sent.push(method)
										return sent.length % 3 === 1
											? Effect.fail(
													WorkflowHttpRefused.make({
														error_type: "http_unavailable",
														message: "The request failed.",
														unrecoverable: false,
													}),
												)
											: Effect.succeed({ output: { status: 200, headers: [], body: {} } })
									}),
							},
						)
						const settled = (runId: string) =>
							waitUntil(
								() =>
									["completed", "failed"].includes(
										cluster.getRunEntry(runId).controller.store.getRun()?.status ?? "",
									),
								`${runId} to end`,
							)
						const failedRun = Effect.gen(function* () {
							const run = yield* executor.startRun({
								automation_id: automationId,
								workspace_id: WORKSPACE_ID,
								trigger_type: "manual",
							})
							if (run.status !== "started") {
								throw new Error(run.status)
							}
							yield* settled(run.run_id)
							return run.run_id
						})
						const resume = (runId: string) =>
							executor.recoverRun({
								automation_id: automationId,
								workspace_id: WORKSPACE_ID,
								run_id: runId,
							})
						try {
							const first = yield* failedRun
							const both = yield* Effect.all([resume(first), resume(first)], { concurrency: 2 })
							expect(both.map(({ status }) => status).sort()).toEqual(["started", "starting"])
							expect(yield* resume(first)).toEqual({
								status: "duplicate",
								run_id: automationRunId(automationId, 2),
							})
							expect(store.getDetails().runs_count).toBe(2)
							yield* settled(automationRunId(automationId, 2))
							expect(sent).toEqual(["GET", "GET", "POST"])

							const second = yield* failedRun
							recordCuts = 1
							expect(Exit.isFailure(yield* Effect.exit(resume(second)))).toBe(true)
							expect(yield* resume(second)).toEqual({
								status: "duplicate",
								run_id: automationRunId(automationId, 4),
							})
							yield* settled(automationRunId(automationId, 4))
							expect(sent).toEqual(["GET", "GET", "POST", "GET", "GET", "POST"])

							const third = yield* failedRun
							createCuts = 1
							const cut = yield* Effect.forkChild(resume(third))
							yield* waitUntil(() => createCuts === 0, "the resume to be cut")
							expect(yield* resume(third)).toMatchObject({ status: "starting" })
							clockMs += ADMISSION_CHECK_INTERVAL_MS
							const retried = yield* Effect.all([resume(third), resume(third)], { concurrency: 2 })
							expect(retried.map(({ status }) => status).sort()).toEqual(["started", "starting"])
							const resumed = automationRunId(automationId, 6)
							expect(yield* resume(third)).toEqual({ status: "duplicate", run_id: resumed })
							yield* settled(resumed)
							expect(store.getDetails().runs_count).toBe(6)
							expect(sent).toHaveLength(9)
							yield* Fiber.interrupt(cut)
						} finally {
							yield* close()
						}
					}),
					() => clockMs,
				),
			)
		} finally {
			cluster.close()
		}
	})

	it("delivers a run's last usage when its object is cut during the delivery", async () => {
		const db = new DatabaseSync(":memory:")
		const nowMs = 1_700_014_000_000
		const delivered: Array<string> = []
		const open = (deliverUsage: (usage: RunModelUsage) => Effect.Effect<void>) =>
			makeAutomationRunObjectController({
				sql: makeNodeDoSql(db),
				now: () => nowMs,
				alarmPlatform: { setAlarm: () => {} },
				deliverUsage,
			})
		try {
			const usage: RunModelUsage = {
				id: "usage_last",
				workspace_id: WORKSPACE_ID,
				session_id: "",
				agent_id: "",
				automation_id: "auto_usage",
				automation_run_id: "arun_usage_1",
				model: "test/model",
				input_tokens: 1,
				output_tokens: 1,
				total_tokens: 2,
				cost_micro_usd: 5,
				occurred_at_ms: nowMs,
			}
			void Effect.runPromise(open(() => Effect.never).recordModelUsage(usage, true))
			await open((row) => Effect.sync(() => void delivered.push(row.id))).fireAlarm(
				nowMs + RECOVERY_TICK_INTERVAL_MS,
			)
			expect(delivered).toEqual([usage.id])
		} finally {
			db.close()
		}
	})

	it("gives the slot back when a run fails to start after it was admitted", async () => {
		const clockMs = 1_700_012_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_failed_start")
		const store = cluster.getAutomationStore(automationId)
		const graph: AutomationGraph = {
			start: "done",
			nodes: { done: { type: "end", result: "ok" } },
		}
		store.upsertConfig({
			automationId,
			tenantId: WORKSPACE_ID,
			name: "Failed start",
			status: "active",
			graphJson: JSON.stringify(graph),
			maxConcurrency: 1,
		})
		store.patchDetails({ revision: 1 })
		let inits = 0
		const failingFirstInit: AutomationClientService = {
			forAutomation: cluster.client.forAutomation,
			forRun: (runId) => {
				const run = cluster.client.forRun(runId)
				return {
					...run,
					initRun: (input) =>
						Effect.suspend(() => {
							inits += 1
							return inits === 1
								? Effect.die(new Error("run object unreachable"))
								: run.initRun(input)
						}),
				}
			},
		}

		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const iso = yield* makeIsolatedExecutor(
							Layer.succeed(AutomationClient, failingFirstInit),
							() => clockMs,
						)
						try {
							const start = iso.executor.startRun({
								automation_id: automationId,
								workspace_id: WORKSPACE_ID,
								trigger_type: "manual",
							})
							expect(Exit.isFailure(yield* Effect.exit(start))).toBe(true)
							expect(inits).toBe(1)
							expect(store.activeRunCount()).toBe(0)

							const started = yield* start
							if (started.status !== "started") {
								throw new Error("Expected the next run to start")
							}
							const run = cluster.getRunEntry(started.run_id).controller.store
							yield* waitUntil(() => run.getRun()?.status === "completed", "the run to finish")
							expect(store.activeRunCount()).toBe(0)
						} finally {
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

describe("A run whose graph this release cannot read", () => {
	const unreadable = {
		type: "graph_unusable",
		message:
			"This version of Checkfu cannot read the steps of this workflow, so the run stopped. A newer version may have saved the workflow.",
	}
	const post = {
		type: "http",
		method: "POST",
		url: "https://example.com/orders",
		then: { out: "later", error: null, refused: null },
	}
	const later = { type: "step_of_a_newer_release", then: { out: null } }
	/** An HTTP client counting what it sends. */
	const countingHttp = () => {
		const sent = { count: 0 }
		const http: WorkflowHttp["Service"] = {
			send: () =>
				Effect.sync(() => {
					sent.count += 1
					return { output: { status: 200, body: "ordered" } }
				}),
		}
		return { sent, http }
	}
	const readRun = ({ controller }: SharedRunEntry) => {
		const run = controller.store.getRun()
		return { status: run?.status, outcome: parseRunOutcome(run?.outputsJson ?? "") }
	}

	it.each([
		["starts with a step it does not know", { start: "later", nodes: { later } }],
		["has a step it does not know after a request", { start: "post", nodes: { post, later } }],
		[
			"waits before a step it does not know",
			{ start: "hold", nodes: { hold: { type: "wait", for: 60, then: { out: "later" } }, later } },
		],
		["has no steps it can find", {}],
	])("fails once and starts no step when the graph %s", async (_what, graph) => {
		let clockMs = 1_700_020_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_unreadable")
		const store = cluster.getAutomationStore(automationId)
		store.upsertConfig({
			automationId,
			tenantId: WORKSPACE_ID,
			name: "Unreadable",
			status: "active",
			graphJson: JSON.stringify(graph),
			maxConcurrency: 1,
		})
		store.patchDetails({ revision: 1 })
		const { sent, http } = countingHttp()
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const { run_id } = yield* startByHand(executor, automationId)
					const entry = cluster.getRunEntry(run_id)
					yield* waitUntil(() => store.activeRunCount() === 0, "the run to end")
					const failed = {
						status: "failed",
						outcome: { public_status: "failed", error: unreadable },
					}
					expect(readRun(entry)).toEqual(failed)

					clockMs += RECOVERY_TICK_INTERVAL_MS + 2000
					yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
					yield* executor.resumeInterruptedRun({ runId: run_id })
					expect(readRun(entry)).toEqual(failed)
					expect(entry.listAlarmJobs()).toEqual([])
					expect(cluster.runControllers()).toHaveLength(1)
					expect(sent.count).toBe(0)
				}),
			{ http },
		)
	})

	it.each(["releasing its slot", "clearing its settlement"])(
		"counts the steps it ran before once, also when %s was cut and the settlement is repeated",
		async (cutAt) => {
			let clockMs = 1_700_022_000_000
			const cluster = makeSharedAutomationCluster(() => clockMs)
			const automationId = AutomationId.make("auto_unreadable_usage")
			const request = { type: "http", method: "POST", url: "https://example.com/orders" } as const
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Order twice", {
				start: "first",
				nodes: {
					first: { ...request, then: { out: "second", error: null } },
					second: { ...request, then: { out: "hold", error: null } },
					hold: { type: "wait", for: 60, then: { out: "done" } },
					done: { type: "end", result: "held" },
				},
			})
			let cuts = 0
			const cutOnce = <A>(at: string, effect: Effect.Effect<A>) =>
				Effect.suspend(() => {
					if (at !== cutAt || cuts > 0) {
						return effect
					}
					cuts += 1
					return Effect.die(new Error(`cut while ${at}`))
				})
			const client: AutomationClientService = {
				forAutomation: (id) => {
					const object = cluster.client.forAutomation(id)
					return {
						...object,
						releaseRun: (...args) => cutOnce("releasing its slot", object.releaseRun(...args)),
					}
				},
				forRun: (runId) => {
					const object = cluster.client.forRun(runId)
					return { ...object, settled: () => cutOnce("clearing its settlement", object.settled()) }
				},
			}
			const { sent, http } = countingHttp()
			await withExecutor(
				cluster,
				() => clockMs,
				({ executor }) =>
					Effect.gen(function* () {
						const { run_id } = yield* startByHand(executor, automationId)
						const entry = cluster.getRunEntry(run_id)
						yield* waitUntil(() => readRun(entry).status === "waiting", "the run to wait")
						entry.db
							.prepare("UPDATE run_meta SET graph_json = ?")
							.run(JSON.stringify({ start: "first", nodes: { first: post, later } }))
						yield* executor.resumeAfterWait({
							runId: run_id,
							waitId: "hold",
							resolution: "elapsed",
							timedOut: true,
						})
						yield* waitUntil(() => cuts === 1, "the settlement to be cut")
						for (const _ of [1, 2]) {
							clockMs += RECOVERY_TICK_INTERVAL_MS
							yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
						}
						expect(readRun(entry).outcome).toMatchObject({ error: unreadable })
						expect(entry.listAlarmJobs()).toEqual([])
						expect(sent.count).toBe(2)
						const stats = yield* readAutomationStats(cluster.client.forAutomation(automationId))
						expect(stats.workflow_usage).toEqual({ metered_runs: 1, steps: 2, tool_calls: 0 })
					}),
				{ client, http },
			)
		},
	)

	it("fails when its wait ends, and keeps the result of a run that has ended", async () => {
		let clockMs = 1_700_021_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs)
		const automationId = AutomationId.make("auto_unreadable_later")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Hold", {
			start: "hold",
			nodes: {
				hold: { type: "wait", for: 60, then: { out: "done" } },
				done: { type: "end", result: "held" },
			},
		})
		const { sent, http } = countingHttp()
		await withExecutor(
			cluster,
			() => clockMs,
			({ executor }) =>
				Effect.gen(function* () {
					const start = Effect.gen(function* () {
						const { run_id } = yield* startByHand(executor, automationId)
						const entry = cluster.getRunEntry(run_id)
						yield* waitUntil(() => readRun(entry).status === "waiting", "the run to wait")
						return { run_id, entry }
					})
					const replaceGraph = ({ db }: SharedRunEntry) =>
						db
							.prepare("UPDATE run_meta SET graph_json = ?")
							.run(JSON.stringify({ start: "hold", nodes: { hold: post, later } }))
					const ended = yield* start
					clockMs += 60_000
					yield* Effect.promise(() => ended.entry.controller.fireAlarm(clockMs))
					yield* waitUntil(
						() => readRun(ended.entry).status === "completed",
						"the first run to end",
					)
					const result = readRun(ended.entry)
					expect(result.outcome).toMatchObject({ public_status: "succeeded", result: "held" })

					const parked = yield* start
					replaceGraph(ended.entry)
					replaceGraph(parked.entry)
					clockMs += 60_000
					yield* Effect.promise(() => parked.entry.controller.fireAlarm(clockMs))
					yield* waitUntil(
						() => readRun(parked.entry).status === "failed",
						"the parked run to fail",
					)
					expect(readRun(parked.entry).outcome).toMatchObject({
						public_status: "failed",
						error: unreadable,
					})

					yield* executor.resumeInterruptedRun({ runId: ended.run_id })
					yield* executor.resumeAfterWait({
						runId: ended.run_id,
						waitId: "hold",
						resolution: "elapsed",
						timedOut: true,
					})
					expect(readRun(ended.entry)).toEqual(result)
					expect(sent.count).toBe(0)
				}),
			{ http },
		)
	})
})

/** Lists a run's issues in one agent step and posts them in another, as a bot's automation does. */
const registerListAndPost = (store: AutomationStore, automationId: AutomationId) => {
	const agent = { type: "agent" as const, id: "agnt_pieces", version: 1 }
	registerAutomation(store, automationId, "List and post", {
		start: "list_issues",
		nodes: {
			list_issues: {
				type: "agent",
				agent,
				environment_id: "env_pieces",
				prompt: "List the issues.",
				then: { done: "post_list", needs_action: null, error: null },
			},
			post_list: {
				type: "agent",
				agent,
				environment_id: "env_pieces",
				prompt: "Post this: {{nodes.list_issues.output.text}}",
				then: { done: "done", needs_action: null, error: null },
			},
			done: { type: "end", result: "{{nodes.post_list.output.text}}" },
		},
	})
}

/** A harness counting each step's turns; the listing turn runs until `gate` settles. */
const listAndPostHarness = (gate: Promise<void>) => {
	const turns = { list_issues: 0, post_list: 0 }
	const reply = (text: string) => ({
		thinking: null,
		text,
		stop_reason: { type: "end_turn" as const },
		input_tokens: 1,
		output_tokens: 1,
	})
	const harness: Harness["Service"] = {
		...noopHarness,
		runTurn: (args) =>
			args.session_id.endsWith("_list_issues")
				? Effect.sync(() => {
						turns.list_issues += 1
					}).pipe(
						Effect.andThen(Effect.promise(() => gate)),
						Effect.as(reply("KIR-2 is the only issue.")),
					)
				: Effect.sync(() => {
						turns.post_list += 1
						return reply("Posted KIR-2.")
					}),
	}
	return { harness, turns }
}

describe("Automation runs driven in pieces by their run object's alarm", () => {
	it("drives a run whose agent step outlasts two pieces to the end, with one turn and one post", async () => {
		let clockMs = 1_700_006_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_pieces")
		registerListAndPost(cluster.getAutomationStore(automationId), automationId)
		let finishListing = () => {}
		const { harness, turns } = listAndPostHarness(
			new Promise<void>((resolve) => {
				finishListing = resolve
			}),
		)

		await withExecutor(
			cluster,
			() => clockMs,
			(iso) =>
				Effect.gen(function* () {
					seedAgent(iso.tenantMem, clockMs, "agnt_pieces", "env_pieces")
					const started = yield* startByHand(iso.executor, automationId)
					const runEntry = cluster.getRunEntry(started.run_id)
					const status = () => runEntry.controller.store.getRun()?.status
					const driveDueAt = () =>
						runEntry.listAlarmJobs().find((job) => job.kind === RUN_DRIVE_JOB_KIND)?.due_at
					// each ring is one invocation of the run object's alarm, and returns
					const ring = () =>
						Effect.promise(() => {
							clockMs = Math.max(clockMs, driveDueAt() ?? clockMs)
							return runEntry.controller.fireAlarm(clockMs)
						})

					// the start request only rings the run's alarm
					expect(driveDueAt()).toBe(clockMs)
					expect(turns.list_issues).toBe(0)

					// two pieces return while the listing turn runs on
					const sentAt = clockMs
					yield* ring()
					yield* waitUntil(() => turns.list_issues === 1, "the listing turn to start")
					yield* ring()
					expect(status()).toBe("running")
					expect(driveDueAt()).toBeGreaterThan(clockMs)

					finishListing()
					for (let piece = 0; piece < 20 && status() === "running"; piece += 1) {
						yield* ring()
						yield* Effect.sleep("10 millis")
					}
					expect(status()).toBe("completed")
					expect(
						parseRunOutcome(runEntry.controller.store.getRun()?.outputsJson ?? ""),
					).toMatchObject({ public_status: "succeeded", result: "Posted KIR-2." })
					expect(turns).toEqual({ list_issues: 1, post_list: 1 })
					// the step began when its turn was sent, not when a later piece took it up:
					// it reads as long as its turn ran
					const listed = runEntry.controller.store
						.listSteps()
						.map((step) => StepTimes(step.outputJson ?? "{}"))
						.find((step) => step.node === "list_issues")
					expect(listed?.started_at).toBe(sentAt)
					expect(listed?.finished_at).toBeGreaterThan(sentAt)
				}),
			{ harness },
		)
	})

	it("returns from a ring while a revision's turn runs, and keeps count of the attempts", async () => {
		let clockMs = 1_700_008_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_revised")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Revised", {
			start: "draft",
			nodes: {
				draft: {
					type: "agent",
					agent: { type: "agent", id: "agnt_pieces", version: 1 },
					environment_id: "env_pieces",
					prompt: "Write the draft.",
					criteria: { checks: [{ name: "ready", ask: "Is it ready?" }], max_attempts: 2 },
					then: { done: null, not_met: "done", needs_action: null, error: null },
				},
				done: { type: "end", result: "{{nodes.draft.output.text}}" },
			},
		})
		const revise = Promise.withResolvers<void>()
		let turns = 0
		let judged = 0
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: () =>
				Effect.promise(async () => {
					turns += 1
					const turn = turns
					if (turn > 1) {
						await revise.promise
					}
					return {
						thinking: null,
						text: `Draft ${turn}`,
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}
				}),
		}
		const judgment: Judgment["Service"] = {
			ask: () => Effect.die("Unexpected question"),
			askMany: () =>
				Effect.sync(() => {
					judged += 1
					return { probabilities: { ready: [0.05] } }
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			(iso) =>
				Effect.gen(function* () {
					seedAgent(iso.tenantMem, clockMs, "agnt_pieces", "env_pieces")
					const { run_id } = yield* startByHand(iso.executor, automationId)
					const { controller } = cluster.getRunEntry(run_id)
					const ring = () =>
						Effect.promise(() => {
							clockMs += 2000
							return controller.fireAlarm(clockMs)
						}).pipe(Effect.andThen(Effect.sleep("10 millis")))
					for (let piece = 0; piece < 20 && turns < 2; piece += 1) {
						yield* ring()
					}
					yield* ring()
					expect(controller.store.getRun()?.status).toBe("running")
					revise.resolve()
					for (
						let piece = 0;
						piece < 20 && controller.store.getRun()?.status === "running";
						piece += 1
					) {
						yield* ring()
					}
					expect(parseRunOutcome(controller.store.getRun()?.outputsJson ?? "")).toMatchObject({
						public_status: "succeeded",
						result: "Draft 2",
					})
					expect(parseRunProgress(controller.store.getDetails().progress_json).steps).toMatchObject(
						[
							{ node: "draft", exit: "not_met", criteria: [{ attempt: 1 }, { attempt: 2 }] },
							{ node: "done" },
						],
					)
					expect([turns, judged]).toEqual([2, 2])
				}),
			{ harness, judgment },
		)
	})

	it.each([
		{ cut: "after it kept an item of the third wave", keptBefore: 6 },
		{ cut: "by a retryable connection loss after a write", keptBefore: 6, disconnect: true },
		{ cut: "after it sent an item's turn and before it kept it", keptBefore: 5 },
		{ cut: "after its last item and before its step was recorded", keptBefore: 9 },
		{ cut: "after its last item in a workflow that stops at the batch", keptBefore: 9, last: true },
		{ cut: "in a full workspace, with a session open and no turn", keptBefore: 0, limit: 1 },
	])(
		"spreads a batch over sessions in waves, and a piece cut $cut goes on at that wave with one turn per item",
		async ({ keptBefore, disconnect, limit, last }) => {
			let clockMs = 1_700_010_000_000
			// a full workspace frees a slot at its next tick
			const pieceMs = limit === undefined ? 2000 : 15_000
			let openWithoutTurn = () => false
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_batch_waves")
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Batch", {
				start: "file",
				nodes: {
					file: {
						type: "batch",
						items: "{{trigger.body.tickets}}",
						agent: { type: "agent", id: "agnt_pieces", version: 1 },
						environment_id: "env_pieces",
						prompt: "File {{trigger.item}}.",
						concurrency: 3,
						then: { out: last ? null : "done", error: null },
					},
					...(last
						? {}
						: {
								done: {
									type: "end",
									result: "{{nodes.file.output.done}} of {{nodes.file.output.items}}",
								},
							}),
				},
			})
			const turns = new Map<string, number>()
			let running = 0
			let most = 0
			const harness: Harness["Service"] = {
				...noopHarness,
				runTurn: (args) =>
					Effect.gen(function* () {
						turns.set(args.session_id, (turns.get(args.session_id) ?? 0) + 1)
						running += 1
						most = Math.max(most, running)
						yield* Effect.sleep("5 millis")
						running -= 1
						return {
							thinking: null,
							text: "Filed.",
							stop_reason: { type: "end_turn" as const },
							input_tokens: 1,
							output_tokens: 1,
						}
					}),
			}
			const cut = silencingClient(
				cluster.client,
				(method, args) =>
					limit !== undefined
						? method === "armDrive" && openWithoutTurn()
						: keptBefore === 9
							? method === "recordStep" &&
								JSON.stringify(args[0] ?? null).includes('"nodeId":"file"')
							: method === "putBatchItem" &&
								JSON.stringify(args[2] ?? null).includes(`"index":${keptBefore},`),
				disconnect ? "disconnect" : "silent",
			)
			cluster.setRunWrapper(cut.hold)

			await withExecutor(
				cluster,
				() => clockMs,
				(iso) =>
					Effect.gen(function* () {
						seedAgent(iso.tenantMem, clockMs, "agnt_pieces", "env_pieces")
						openWithoutTurn = () =>
							Array.from({ length: 9 }, (_, index) =>
								iso.sessionMem
									.storeFor(`${sessionIdOfNextRun(automationId, 0)}_file_${index}`)
									.getSnapshot(),
							).some((session) => session?.state.turn === 0)
						if (limit !== undefined) {
							const { directory } = iso.tenantMem.service
							yield* directory.createWorkspace({
								id: WORKSPACE_ID,
								name: "Full",
								description: "",
								metadata_json: "{}",
							})
							yield* directory.updateWorkspace({
								id: WORKSPACE_ID,
								name: null,
								description: null,
								metadata_json: null,
								limits: { max_running_sessions: limit },
							})
						}
						const started = yield* iso.executor.startRun({
							automation_id: automationId,
							workspace_id: WORKSPACE_ID,
							trigger_type: "manual",
							delivery: {
								source: "manual",
								body: JSON.stringify({
									tickets: Array.from({ length: 9 }, (_, index) => `ticket ${index}`),
								}),
							},
						})
						if (started.status !== "started") {
							throw new Error("Expected run to start")
						}
						const runEntry = cluster.getRunEntry(started.run_id)
						const status = () => runEntry.controller.store.getRun()?.status
						const ring = () =>
							Effect.promise(() => {
								clockMs += pieceMs
								return runEntry.controller.fireAlarm(clockMs)
							})
						// pieces return one after another until one is cut and never returns
						for (let piece = 0; piece < 60 && !cut.silenced(); piece += 1) {
							let returned = false
							void runEntry.controller.fireAlarm((clockMs += pieceMs)).then(() => {
								returned = true
							})
							yield* waitUntil(() => returned || cut.silenced(), "the piece to return or be cut")
							yield* Effect.sleep("10 millis")
						}
						expect(cut.silenced()).toBe(true)
						cut.speak()
						for (let piece = 0; piece < 60 && status() === "running"; piece += 1) {
							yield* ring()
							yield* Effect.sleep("20 millis")
						}
						expect(status()).toBe("completed")
						expect(
							parseRunOutcome(runEntry.controller.store.getRun()?.outputsJson ?? ""),
						).toMatchObject({ public_status: "succeeded", ...(last ? {} : { result: "9 of 9" }) })
						expect(turns.size).toBe(9)
						expect([...turns.values()].every((count) => count === 1)).toBe(true)
						expect(most).toBeLessThanOrEqual(3)
						expect(
							runEntry.controller.store
								.listBatchItems({ node: "file", visit: 1, limit: 20 })
								.map(({ index, state }) => [index, state.type]),
						).toEqual(Array.from({ length: 9 }, (_, index) => [index, "done"]))
					}),
				{ harness },
			)
		},
	)

	it("runs a thousand items to an outcome each, never more than its concurrency at once", async () => {
		let clockMs = 1_700_011_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_batch_large")
		registerAutomation(cluster.getAutomationStore(automationId), automationId, "Large batch", {
			start: "file",
			nodes: {
				file: {
					type: "batch",
					items: "{{trigger.body.tickets}}",
					agent: { type: "agent", id: "agnt_pieces", version: 1 },
					environment_id: "env_pieces",
					prompt: "File {{trigger.item}}.",
					concurrency: 50,
					then: { out: "done", error: null },
				},
				done: { type: "end", result: "{{nodes.file.output.done}} of {{nodes.file.output.items}}" },
			},
		})
		let turns = 0
		let running = 0
		let most = 0
		const harness: Harness["Service"] = {
			...noopHarness,
			runTurn: () =>
				Effect.gen(function* () {
					turns += 1
					running += 1
					most = Math.max(most, running)
					yield* Effect.yieldNow
					running -= 1
					return {
						thinking: null,
						text: "Filed.",
						stop_reason: { type: "end_turn" as const },
						input_tokens: 1,
						output_tokens: 1,
					}
				}),
		}
		await withExecutor(
			cluster,
			() => clockMs,
			(iso) =>
				Effect.gen(function* () {
					seedAgent(iso.tenantMem, clockMs, "agnt_pieces", "env_pieces")
					const started = yield* iso.executor.startRun({
						automation_id: automationId,
						workspace_id: WORKSPACE_ID,
						trigger_type: "manual",
						delivery: {
							source: "manual",
							body: JSON.stringify({
								tickets: Array.from({ length: 1000 }, (_, index) => index),
							}),
						},
					})
					if (started.status !== "started") {
						throw new Error("Expected run to start")
					}
					const runEntry = cluster.getRunEntry(started.run_id)
					const status = () => runEntry.controller.store.getRun()?.status
					for (let piece = 0; piece < 200 && status() === "running"; piece += 1) {
						// past the turn's ring, and past the tick that frees the workspace's running slots
						clockMs += 15_000
						yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))
					}
					expect(status()).toBe("completed")
					expect(
						parseRunOutcome(runEntry.controller.store.getRun()?.outputsJson ?? ""),
					).toMatchObject({ public_status: "succeeded", result: "1000 of 1000" })
					expect(turns).toBe(1000)
					expect(most).toBeLessThanOrEqual(50)
				}),
			{ harness },
		)
	}, 120_000)

	it("rings less often as an agent's turn runs on, setting the alarm at most once a piece", async () => {
		let clockMs = 1_700_008_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cadence")
		registerListAndPost(cluster.getAutomationStore(automationId), automationId)
		let finishListing = () => {}
		const { harness, turns } = listAndPostHarness(
			new Promise<void>((resolve) => {
				finishListing = resolve
			}),
		)

		try {
			await Effect.runPromise(
				withVirtualClock(
					Effect.gen(function* () {
						const iso = yield* makeIsolatedExecutor(cluster.layer, () => clockMs, harness)
						seedAgent(iso.tenantMem, clockMs, "agnt_pieces", "env_pieces")
						cluster.setDriver(iso.executor)
						try {
							const started = yield* startByHand(iso.executor, automationId)
							const runEntry = cluster.getRunEntry(started.run_id)
							const driveDueAt = () =>
								runEntry.listAlarmJobs().find((job) => job.kind === RUN_DRIVE_JOB_KIND)?.due_at
							const startedAt = clockMs
							const setsAtStart = runEntry.alarmSets()

							// the listing turn runs for a minute, and each piece rings the next
							let pieces = 0
							for (;;) {
								const due = driveDueAt()
								if (due === undefined || due >= startedAt + 60_000) {
									break
								}
								clockMs = due
								yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))
								yield* waitUntil(() => turns.list_issues === 1, "the listing turn to start")
								pieces += 1
							}
							expect(runEntry.controller.store.getRun()?.status).toBe("running")
							// the platform warns past ten sets a minute
							expect(runEntry.alarmSets() - setsAtStart).toBeLessThanOrEqual(pieces)
							expect(runEntry.alarmSets()).toBeLessThanOrEqual(10)
							// the last rings come about 15 seconds apart
							expect((driveDueAt() ?? 0) - clockMs).toBeGreaterThanOrEqual(14_000)
							expect((driveDueAt() ?? 0) - clockMs).toBeLessThanOrEqual(15_000)
						} finally {
							finishListing()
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

	it("resumes a piece cut mid-step at the run's next ring, starting no second turn", async () => {
		let clockMs = 1_700_007_000_000
		const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
		const automationId = AutomationId.make("auto_cut_piece")
		registerListAndPost(cluster.getAutomationStore(automationId), automationId)
		const { harness, turns } = listAndPostHarness(Promise.resolve())
		// the piece's Worker is cut as soon as it has recorded the turn its step sent
		const cut = silencingClient(
			cluster.client,
			(method, args) =>
				method === "patchDetails" &&
				JSON.stringify(args[0] ?? null).includes(String.raw`\"active_session\":{`),
		)
		cluster.setRunWrapper(cut.hold)

		await withExecutor(
			cluster,
			() => clockMs,
			(iso) =>
				Effect.gen(function* () {
					seedAgent(iso.tenantMem, clockMs, "agnt_pieces", "env_pieces")
					const started = yield* startByHand(iso.executor, automationId)
					const runEntry = cluster.getRunEntry(started.run_id)
					const status = () => runEntry.controller.store.getRun()?.status

					// the first piece never returns
					void runEntry.controller.fireAlarm(clockMs)
					yield* waitUntil(cut.silenced, "the piece to send its turn and be cut")
					yield* waitUntil(() => turns.list_issues === 1, "the listing turn to run")

					// the platform rings the alarm whose invocation was cut again
					cut.speak()
					for (let piece = 0; piece < 20 && status() === "running"; piece += 1) {
						clockMs += 2000
						yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))
						yield* Effect.sleep("10 millis")
					}
					expect(status()).toBe("completed")
					expect(
						parseRunOutcome(runEntry.controller.store.getRun()?.outputsJson ?? ""),
					).toMatchObject({ public_status: "succeeded", result: "Posted KIR-2." })
					expect(turns).toEqual({ list_issues: 1, post_list: 1 })
				}),
			{ harness },
		)
	})

	// A piece can be cut on either side of the stretch in which the run keeps its step's session:
	// after the turn is sent and before the session is kept, or once the reply is read and the
	// session let go, before the step is recorded.
	it.each([
		{
			cut: "before it kept the session its turn was sent to",
			silencesAfter: (marked: boolean, method: string) => marked && method === "getDetails",
		},
		{
			cut: "after it read the reply and before it recorded the step",
			silencesAfter: (_marked: boolean, method: string, patch: string) =>
				method === "patchDetails" && patch.includes(String.raw`\"active_session\":null`),
		},
	])(
		"records an agent step whose piece was cut $cut as long as its turn ran",
		async ({ silencesAfter }) => {
			let clockMs = 1_700_009_000_000
			const cluster = makeSharedAutomationCluster(() => clockMs, { pieces: true })
			const automationId = AutomationId.make("auto_cut_times")
			registerListAndPost(cluster.getAutomationStore(automationId), automationId)
			let finishListing = () => {}
			const { harness, turns } = listAndPostHarness(
				new Promise<void>((resolve) => {
					finishListing = resolve
				}),
			)
			let marked = false
			const cut = silencingClient(cluster.client, (method, args) => {
				const patch = JSON.stringify(args[0] ?? null)
				const silences = silencesAfter(marked, method, patch)
				marked ||= method === "patchDetails" && patch.includes("in_flight")
				return silences
			})
			cluster.setRunWrapper(cut.hold)

			await withExecutor(
				cluster,
				() => clockMs,
				(iso) =>
					Effect.gen(function* () {
						seedAgent(iso.tenantMem, clockMs, "agnt_pieces", "env_pieces")
						const started = yield* startByHand(iso.executor, automationId)
						const runEntry = cluster.getRunEntry(started.run_id)
						const status = () => runEntry.controller.store.getRun()?.status
						// a ring whose piece may be cut, and then never returns
						const ring = () => {
							void runEntry.controller.fireAlarm(clockMs)
							return Effect.sleep("20 millis")
						}

						// the listing turn is sent, and runs for half a minute
						const sentAt = clockMs
						yield* ring()
						yield* waitUntil(() => turns.list_issues === 1, "the listing turn to start")
						clockMs += 30_000
						finishListing()
						for (let piece = 0; piece < 20 && !cut.silenced(); piece += 1) {
							yield* ring()
						}
						expect(cut.silenced()).toBe(true)
						expect(status()).toBe("running")

						// the platform rings the alarm whose invocation was cut again
						cut.speak()
						for (let piece = 0; piece < 20 && status() === "running"; piece += 1) {
							clockMs += 2000
							yield* Effect.promise(() => runEntry.controller.fireAlarm(clockMs))
							yield* Effect.sleep("10 millis")
						}
						expect(status()).toBe("completed")
						expect(turns).toEqual({ list_issues: 1, post_list: 1 })
						const listed = runEntry.controller.store
							.listSteps()
							.map((step) => StepTimes(step.outputJson ?? "{}"))
							.find((step) => step.node === "list_issues")
						expect(listed?.started_at).toBe(sentAt)
						expect(listed?.finished_at).toBeGreaterThanOrEqual(sentAt + 30_000)
					}),
				{ harness },
			)
		},
	)
})

for (const pieces of [false, true]) {
	it.each(["resolved", "checkpoint", "signal", "cancel", "repeat"] as const)(
		`recovers a wait after the driver stops at %s (pieces=${pieces})`,
		{ timeout: 15_000 },
		async (cut) => {
			let clockMs = 1_700_004_000_000
			const now = () => clockMs
			const cluster = makeSharedAutomationCluster(now, { pieces })
			const automationId = AutomationId.make("auto_resume_wait")
			registerAutomation(cluster.getAutomationStore(automationId), automationId, "Resume wait", {
				start: "hold",
				nodes: {
					hold:
						cut === "signal"
							? {
									type: "wait",
									until: { signal: "ready", timeout: 600 },
									then: { out: "done", timed_out: "late" },
								}
							: { type: "wait", for: 600, then: { out: cut === "repeat" ? "check" : "done" } },
					...(cut === "signal" ? { late: { type: "end" as const, result: "late" } } : {}),
					...(cut === "repeat"
						? {
								check: {
									type: "if" as const,
									cases: [
										{
											when: { all: [{ value: "ready", op: "equals" as const, to: "ready" }] },
											then: "hold",
										},
									],
									else: "done",
									repeat: { exit: "case_1", max_attempts: 2, exhausted: "done" },
								},
							}
						: {}),
					done: { type: "end", result: "recovered" },
				},
			})
			try {
				await Effect.runPromise(
					withVirtualClock(
						Effect.gen(function* () {
							const init = yield* makeIsolatedExecutor(cluster.layer, now)
							cluster.setDriver(init.executor)
							const started = yield* startByHand(init.executor, automationId)
							const entry = cluster.getRunEntry(started.run_id)
							const store = entry.controller.store
							if (pieces) {
								yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
							}
							yield* waitUntil(() => store.getRun()?.status === "waiting", "delay")
							const deadline = clockMs + 600_000
							expect(store.getWait("hold")?.deadlineAt).toBe(deadline)
							yield* init.close()
							const cutting = silencingClient(
								cluster.client,
								(method, args) =>
									method === "patchDetails" &&
									JSON.stringify(args[0]).includes(
										cut !== "checkpoint"
											? String.raw`\"public_status\":\"running\"`
											: "progress_json",
									),
							)
							const cutWorker = yield* makeIsolatedExecutor(cutting.layer, now)
							cluster.setDriver({
								resumeAfterWait: (input) =>
									cutWorker.executor.resumeAfterWait(input).pipe(
										Effect.provideService(LocalAutomationRun, {
											runId: input.runId,
											run: cutting.hold(entry.controller),
										}),
									),
							})
							if (cut === "signal") {
								expect(
									yield* cutWorker.executor.resolveWait({
										run_id: started.run_id,
										wait_id: "hold",
										payload: { resolution: "received" },
									}),
								).toEqual({ resolved: true })
							} else {
								clockMs = deadline
								yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
							}
							yield* waitUntil(cutting.silenced, "cut after " + cut)
							expect(store.getWait("hold")?.status).toBe(
								cut === "signal" ? "resolved" : "timed_out",
							)
							yield* cutWorker.close()
							const recovered = yield* makeIsolatedExecutor(cluster.layer, now)
							cluster.setDriver(recovered.executor)
							try {
								if (cut === "cancel") {
									expect(yield* recovered.executor.requestCancel(started.run_id)).toEqual({
										cancelled: true,
									})
								}
								for (let i = 0; i < 2; i++) {
									clockMs += RECOVERY_TICK_INTERVAL_MS
									yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
									yield* waitUntil(() => store.getRun()?.status !== "running", "recovered wait")
								}
								if (cut === "cancel") {
									expect(store.getRun()?.status).toBe("cancelled")
									expect(store.listSteps()).toHaveLength(0)
									return
								}
								if (cut === "repeat") {
									expect(store.getWait("hold/2")?.status).toBe("open")
									yield* recovered.executor.resumeAfterWait({
										runId: started.run_id,
										waitId: "hold",
										resolution: "elapsed",
										timedOut: true,
									})
									expect(
										parseRunPosition(store.getDetails().position_json).active_wait?.wait_id,
									).toBe("hold/2")
									clockMs += 600_000
									yield* Effect.promise(() => entry.controller.fireAlarm(clockMs))
									yield* waitUntil(() => store.getRun()?.status === "completed", "repeat visit")
								}
								expect(parseRunOutcome(store.getRun()?.outputsJson ?? "")).toMatchObject({
									public_status: "succeeded",
									result: "recovered",
								})
								expect(store.listSteps().map((step) => step.nodeId)).toEqual(
									cut === "repeat" ? ["hold", "check", "hold", "check", "done"] : ["hold", "done"],
								)
								expect(store.getWait("hold")?.deadlineAt).toBe(deadline)
							} finally {
								cluster.setDriver(undefined)
								yield* recovered.close()
							}
						}),
						now,
					),
				)
			} finally {
				cluster.close()
			}
		},
	)
}
