import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { DatabaseSync } from "node:sqlite"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeNodeDoSql } from "../Sqlite/NodeSqlStorage.ts"
import { AutomationClient, makeAutomationClientFromStores } from "./AutomationClient.ts"
import type { AutomationClientService } from "./AutomationClient.ts"
import { makeAutomationRunObjectController } from "./AutomationRun.do.ts"
import type {
	AutomationRunDriverService,
	AutomationRunObjectController,
} from "./AutomationRun.do.ts"
import { makeAutomationStore } from "./AutomationStore.ts"
import type { AutomationRunStore, AutomationStore, RunModelUsage } from "./AutomationStore.ts"

const MAX_TIMER_DELAY_MS = 2_147_483_647

export interface AutomationClientMemoryOptions {
	readonly autoFireAlarms?: boolean
	readonly tenants?: TenantClientService
	readonly driver?: AutomationRunDriverService
}

export const makeAutomationClientMemory = (
	now?: () => number,
	options?: AutomationClientMemoryOptions,
) => {
	const dbs = new Map<string, DatabaseSync>()
	const automationStores = new Map<string, AutomationStore>()
	const runControllers = new Map<string, AutomationRunObjectController>()
	const runTimers = new Map<string, () => void>()
	const scheduledAlarmAt = new Map<string, number | null>()
	const autoFireAlarms = options?.autoFireAlarms ?? true
	let activeDriver: AutomationRunDriverService | undefined = options?.driver
	let activeUsageDelivery: ((usage: RunModelUsage) => Effect.Effect<void>) | undefined
	let latestClock: Clock.Clock | undefined
	let closed = false

	let clockNow: () => number = now ?? Date.now
	const readNow = () => clockNow()
	const runSync = <A>(fn: () => A): Effect.Effect<A> =>
		now !== undefined
			? Effect.sync(fn)
			: Effect.clockWith((clock) => {
					latestClock = clock
					return Effect.flatMap(clock.currentTimeMillis, (ms) => {
						clockNow = () => ms
						return Effect.sync(fn)
					})
				})

	const withCapturedClock = <A>(effect: Effect.Effect<A>): Effect.Effect<A> =>
		now !== undefined
			? effect
			: Effect.clockWith((clock) => {
					latestClock = clock
					return Effect.flatMap(clock.currentTimeMillis, (ms) => {
						clockNow = () => ms
						return effect
					})
				})

	const runDriverEffect = <A>(effect: Effect.Effect<A>): Promise<A> =>
		Effect.runPromise(
			latestClock === undefined ? effect : Effect.provideService(effect, Clock.Clock, latestClock),
		)

	const clearRunTimer = (runId: string) => {
		const cancel = runTimers.get(runId)
		if (cancel !== undefined) {
			runTimers.delete(runId)
			cancel()
		}
	}

	const automationStoreFor = (automationId: string): AutomationStore => {
		let store = automationStores.get(automationId)
		if (store === undefined) {
			const db = new DatabaseSync(":memory:")
			dbs.set(`auto:${automationId}`, db)
			store = makeAutomationStore(makeNodeDoSql(db), readNow)
			automationStores.set(automationId, store)
		}
		return store
	}

	const runControllerFor = (runId: string): AutomationRunObjectController => {
		let controller = runControllers.get(runId)
		if (controller === undefined) {
			const db = new DatabaseSync(":memory:")
			dbs.set(`run:${runId}`, db)
			controller = makeAutomationRunObjectController({
				sql: makeNodeDoSql(db),
				now: readNow,
				driver: {
					resumeAfterWait: (input) =>
						activeDriver === undefined ? Effect.void : activeDriver.resumeAfterWait(input),
					settleRun: (input) => activeDriver?.settleRun?.(input) ?? Effect.void,
				},
				deliverUsage: (usage) =>
					activeUsageDelivery === undefined ? Effect.void : activeUsageDelivery(usage),
				runEffect: runDriverEffect,
				alarmPlatform: {
					setAlarm: (atMs) => {
						scheduledAlarmAt.set(runId, atMs)
						clearRunTimer(runId)
						if (!autoFireAlarms || closed) {
							return
						}
						const delayMs = Math.max(0, atMs - readNow())
						if (delayMs > MAX_TIMER_DELAY_MS) {
							return
						}
						const fire = () => {
							runTimers.delete(runId)
							if (closed || !runControllers.has(runId)) {
								return
							}
							const target = runControllers.get(runId)
							if (target !== undefined) {
								void target.fireAlarm(atMs).catch(() => undefined)
							}
						}
						// Sleep on the clock that drove the run, so a test clock decides when the alarm fires.
						if (latestClock !== undefined) {
							const fiber = Effect.runFork(
								Effect.sleep(delayMs).pipe(
									Effect.andThen(Effect.sync(fire)),
									Effect.provideService(Clock.Clock, latestClock),
								),
							)
							runTimers.set(runId, () => fiber.interruptUnsafe())
							return
						}
						const timer = setTimeout(fire, delayMs)
						timer.unref?.()
						runTimers.set(runId, () => clearTimeout(timer))
					},
					deleteAlarm: () => {
						scheduledAlarmAt.set(runId, null)
						clearRunTimer(runId)
					},
				},
			})
			runControllers.set(runId, controller)
		}
		return controller
	}

	const runStoreFor = (runId: string): AutomationRunStore => runControllerFor(runId).store

	const baseService = makeAutomationClientFromStores(
		automationStoreFor,
		runStoreFor,
		runSync,
		options?.tenants,
	)

	const service: AutomationClientService = {
		forAutomation: baseService.forAutomation,
		forRun: (runId) => {
			const c = () => runControllerFor(runId)
			return {
				initRun: (input) => withCapturedClock(Effect.suspend(() => c().initRun(input))),
				getRun: () => withCapturedClock(Effect.suspend(() => c().getRun())),
				getRecord: () => withCapturedClock(Effect.suspend(() => c().getRecord())),
				keepRunAlive: () => withCapturedClock(Effect.suspend(() => c().keepRunAlive())),
				armDrive: (delayMs) => withCapturedClock(Effect.suspend(() => c().armDrive(delayMs))),
				recordStep: (input) => withCapturedClock(Effect.suspend(() => c().recordStep(input))),
				listSteps: (limit) => withCapturedClock(Effect.suspend(() => c().listSteps(limit))),
				getWait: (waitId) => withCapturedClock(Effect.suspend(() => c().getWait(waitId))),
				openWait: (input) => withCapturedClock(Effect.suspend(() => c().openWait(input))),
				announced: (waitId) => withCapturedClock(Effect.suspend(() => c().announced(waitId))),
				resolveWait: (waitId, signalPayloadJson) =>
					withCapturedClock(Effect.suspend(() => c().resolveWait(waitId, signalPayloadJson))),
				openForkBranch: (branchId, forkNodeId) =>
					withCapturedClock(Effect.suspend(() => c().openForkBranch(branchId, forkNodeId))),
				settleForkBranch: (branchId, status, outputJson) =>
					withCapturedClock(
						Effect.suspend(() => c().settleForkBranch(branchId, status, outputJson)),
					),
				listForkBranches: (forkNodeId) =>
					withCapturedClock(Effect.suspend(() => c().listForkBranches(forkNodeId))),
				putBatchItem: (node, visit, item) =>
					withCapturedClock(Effect.suspend(() => c().putBatchItem(node, visit, item))),
				listBatchItems: (input) =>
					withCapturedClock(Effect.suspend(() => c().listBatchItems(input))),
				countBatchItems: (node, visit) =>
					withCapturedClock(Effect.suspend(() => c().countBatchItems(node, visit))),
				latestBatchVisit: (node) =>
					withCapturedClock(Effect.suspend(() => c().latestBatchVisit(node))),
				claimDispatch: (marker) =>
					withCapturedClock(Effect.suspend(() => c().claimDispatch(marker))),
				isDispatchClaimed: (marker) =>
					withCapturedClock(Effect.suspend(() => c().isDispatchClaimed(marker))),
				recordModelUsage: (usage, priced) =>
					withCapturedClock(Effect.suspend(() => c().recordModelUsage(usage, priced))),
				getModelSpend: () => withCapturedClock(Effect.suspend(() => c().getModelSpend())),
				reportBudgetSpend: (report) =>
					withCapturedClock(Effect.suspend(() => c().reportBudgetSpend(report))),
				getBudgetUse: () => withCapturedClock(Effect.suspend(() => c().getBudgetUse())),
				endRun: (finish) => withCapturedClock(Effect.suspend(() => c().endRun(finish))),
				settled: () => withCapturedClock(Effect.suspend(() => c().settled())),
				getDetails: () => withCapturedClock(Effect.suspend(() => c().getDetails())),
				patchDetails: (patch) => withCapturedClock(Effect.suspend(() => c().patchDetails(patch))),
				eraseContents: () => withCapturedClock(Effect.suspend(() => c().eraseContents())),
				eraseWithBranches: () => withCapturedClock(Effect.suspend(() => c().eraseWithBranches())),
			}
		},
	}

	const layer = Layer.succeed(AutomationClient, service)

	const setDriver = (driver: AutomationRunDriverService | undefined) => {
		activeDriver = driver
	}

	const setUsageDelivery = (
		deliver: ((usage: RunModelUsage) => Effect.Effect<void>) | undefined,
	) => {
		activeUsageDelivery = deliver
	}

	const fireRunAlarm = (runId: string, atMs?: number) => runControllerFor(runId).fireAlarm(atMs)

	const getScheduledRunAlarm = (runId: string): number | null => scheduledAlarmAt.get(runId) ?? null

	const close = () => {
		closed = true
		const cancels = [...runTimers.values()]
		runTimers.clear()
		for (const cancel of cancels) {
			cancel()
		}
		for (const db of dbs.values()) {
			db.close()
		}
		dbs.clear()
		automationStores.clear()
		runControllers.clear()
		scheduledAlarmAt.clear()
	}

	return {
		service,
		layer,
		automationStoreFor,
		runStoreFor,
		runControllerFor,
		setDriver,
		setUsageDelivery,
		fireRunAlarm,
		getScheduledRunAlarm,
		close,
	}
}
