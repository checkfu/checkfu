import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { ArtifactBucket } from "../Artifacts/ArtifactStore.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "./SessionState.ts"
import type {
	ContainerRebuildSeed,
	JournalStepSummary,
	SessionAction,
	SessionCoreState,
	SessionTransitionResult,
} from "./SessionState.ts"
import { makeSessionStore } from "./SessionStore.ts"
import type {
	ChildSessionRecord,
	SessionEventPage,
	SessionEventRow,
	SessionForkSnapshot,
	SessionMeta,
	SessionStore,
} from "./SessionStore.ts"

const RECOVERY_JOB_ID = "session:recovery-tick"
const RECOVERY_JOB_KIND = "session_recovery_tick"
const OUTBOX_JOB_KIND = "session_tenant_outbox"

export type SessionObjectShape = {
	readonly init: (input: {
		readonly sessionId: string
		readonly tenantId: string
		readonly agentId: string
		readonly agentVersion: number
		readonly environmentId: string
		readonly harness: string
		readonly model: string
		readonly lineageId?: string
		readonly refName?: string
		readonly harnessHomeRef?: string
		readonly parentSessionId?: string | null
		readonly limitMicroUsd?: number
		readonly maxSteps?: number
	}) => Effect.Effect<{ readonly meta: SessionMeta; readonly state: SessionCoreState }>
	readonly getMeta: () => Effect.Effect<SessionMeta>
	readonly getState: () => Effect.Effect<SessionCoreState>
	readonly applyAction: (action: SessionAction) => Effect.Effect<SessionTransitionResult>
	readonly appendEvent: (input: {
		readonly eventId: string
		readonly turn: number
		readonly type: string
		readonly payload: unknown
		readonly commitId?: string | null
	}) => Effect.Effect<SessionEventRow>
	readonly listEvents: (options?: {
		readonly afterSeq?: number
		readonly limit?: number
	}) => Effect.Effect<SessionEventPage>
	readonly recordStep: (input: {
		readonly runId: string
		readonly turn: number
		readonly kind: string
		readonly commitId?: string | null
		readonly payload: unknown
		readonly compactionSummary?: string | null
		readonly stepSchemaVersion?: number
	}) => Effect.Effect<JournalStepSummary>
	readonly rebuildSeedForContainer: (maxRecentSteps?: number) => Effect.Effect<ContainerRebuildSeed>
	readonly exportForkSnapshot: (atSeq?: number) => Effect.Effect<SessionForkSnapshot>
	readonly importForkEvents: (
		events: ReadonlyArray<SessionEventRow>,
		headCommitId: string | null,
	) => Effect.Effect<void>
	readonly registerChild: (input: {
		readonly childSessionId: string
		readonly parentTurn: number
		readonly harness: string
	}) => Effect.Effect<ChildSessionRecord>
	readonly settleChild: (
		childSessionId: string,
		status: "completed" | "failed" | "aborted",
	) => Effect.Effect<void>
	readonly listChildren: () => Effect.Effect<ReadonlyArray<ChildSessionRecord>>
	readonly receiveTenantBudgetStop: () => Effect.Effect<SessionTransitionResult>
	readonly erase: () => Effect.Effect<void>
}

export class SessionDO extends Cloudflare.DurableObject<SessionDO, SessionObjectShape>()(
	"SessionDO",
) {}

export const SessionDOLive = SessionDO.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
			const runtime = yield* RuntimeContext
			const runWith = Effect.runPromiseWith(yield* Effect.context<never>())
			return { state, bucket, runtime, runWith }
		}),
		({ state, bucket, runtime, runWith }) => {
			const { storage } = state.raw
			const sql = wrapDurableObjectSql(storage)

			let storeInstance: SessionStore | undefined
			let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined

			const store = () =>
				(storeInstance ??= makeSessionStore(sql, {
					spillover: {
						put: (key, bytes) =>
							runWith(
								bucket
									.put(key, bytes)
									.pipe(Effect.provideService(RuntimeContext, runtime), Effect.asVoid),
							),
						get: (key) =>
							runWith(
								Effect.gen(function* () {
									const obj = yield* bucket.get(key)
									return obj === null ? null : yield* obj.bytes()
								}).pipe(Effect.provideService(RuntimeContext, runtime)),
							),
					},
				}))

			const alarms = () =>
				(alarmsInstance ??= makeAlarmJobs(sql, {
					setAlarm: (at) => storage.setAlarm(at),
					deleteAlarm: () => storage.deleteAlarm(),
				}))

			const armRecoveryIfRunning = async (core: SessionCoreState, nowMs: number) => {
				if (core.status === "running") {
					await alarms().schedule({
						jobId: RECOVERY_JOB_ID,
						kind: RECOVERY_JOB_KIND,
						dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
					})
				} else {
					await alarms().cancel(RECOVERY_JOB_ID)
				}
			}

			const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					Effect.promise(async () => {
						const currentStore = store()
						const currentAlarms = alarms()
						await currentAlarms.runDue(nowMs, {
							[RECOVERY_JOB_KIND]: async () => {
								const transition = currentStore.applyAction({
									type: "recovery_strike",
									atMs: nowMs,
								})
								await armRecoveryIfRunning(transition.state, nowMs)
							},
							[OUTBOX_JOB_KIND]: async () => {
								await currentStore.flushTenantOutbox(async () => undefined, nowMs)
							},
						})
					}),
				)

			return Effect.sync((): SessionObjectShape & Cloudflare.DurableObjectShape => ({
				alarm,
				init: (input) => Effect.sync(() => store().initSession(input)),
				getMeta: () => Effect.sync(() => store().getMeta()),
				getState: () => Effect.sync(() => store().getState()),
				applyAction: (action) =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(async () => {
							const transition = store().applyAction(action)
							await armRecoveryIfRunning(transition.state, nowMs)
							return transition
						}),
					),
				appendEvent: (input) => Effect.promise(() => store().appendEvent(input)),
				listEvents: (options) => Effect.sync(() => store().listEvents(options)),
				recordStep: (input) => Effect.promise(() => store().recordStep(input)),
				rebuildSeedForContainer: (maxRecentSteps) =>
					Effect.sync(() => store().rebuildSeedForContainer(maxRecentSteps)),
				exportForkSnapshot: (atSeq) => Effect.sync(() => store().exportForkSnapshot(atSeq)),
				importForkEvents: (events, headCommitId) =>
					Effect.sync(() => store().importForkEvents(events, headCommitId)),
				registerChild: (input) => Effect.sync(() => store().registerChild(input)),
				settleChild: (childSessionId, status) =>
					Effect.sync(() => store().settleChild(childSessionId, status)),
				listChildren: () => Effect.sync(() => store().listChildren()),
				receiveTenantBudgetStop: () =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.promise(async () => {
							const transition = store().applyAction({ type: "tenant_budget_stop" })
							await armRecoveryIfRunning(transition.state, nowMs)
							return transition
						}),
					),
				erase: () =>
					Effect.promise(async () => {
						store().eraseAll()
						await storage.deleteAlarm()
					}),
			}))
		},
	),
)
