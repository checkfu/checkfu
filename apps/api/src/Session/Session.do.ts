import * as Cloudflare from "@alchemy.run/cloudflare"
import { isInQuietHours, nextOccurrence } from "@checkfu/domain/Schedule"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schema from "effect/Schema"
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
	CreateSessionInteractionInput,
	CreateSessionScheduleInput,
	RecordScheduleTickInput,
	ResolveSessionInteractionInput,
	ResolveSessionInteractionResult,
	SessionDetailsRecord,
	SessionEventPage,
	SessionEventRow,
	SessionForkSnapshot,
	SessionInteractionRecord,
	SessionInteractionStatus,
	SessionMeta,
	SessionModelRequestPageItem,
	SessionModelRequestRecord,
	SessionOutputRecord,
	SessionScheduleRecord,
	SessionStore,
	SessionToolConfirmationRecord,
	SessionUsageSummaryRecord,
	UpdateSessionSchedulePatch,
} from "./SessionStore.ts"
import {
	formatSessionWebSocketErrorFrame,
	formatSessionWebSocketEventFrame,
	formatSessionWebSocketPongFrame,
	parseSessionWebSocketFrame,
} from "./SessionWebSocket.ts"

const RECOVERY_JOB_ID = "session:recovery-tick"
const RECOVERY_JOB_KIND = "session_recovery_tick"
const OUTBOX_JOB_KIND = "session_tenant_outbox"
const SCHEDULE_JOB_PREFIX = "session:schedule:"
const SCHEDULE_JOB_KIND = "session_schedule"
const DREAM_JOB_ID = "session:memory-dream"
const DREAM_JOB_KIND = "session_memory_dream"

const handleSessionWebSocketClose: NonNullable<Cloudflare.DurableObjectShape["webSocketClose"]> = (
	socket,
	code,
	reason,
) => socket.close(code, reason).pipe(Effect.ignore)

const ScheduleAlarmPayload = Schema.fromJsonString(Schema.Struct({ scheduleId: Schema.String }))
const StoredScheduleSpec = Schema.fromJsonString(
	Schema.Union([
		Schema.Struct({
			type: Schema.Literal("cron"),
			expression: Schema.String,
			timezone: Schema.optionalKey(Schema.String),
		}),
		Schema.Struct({
			type: Schema.Literal("once"),
			at: Schema.String,
		}),
	]),
)
const StoredQuietHours = Schema.fromJsonString(
	Schema.Struct({
		start_hour: Schema.Finite,
		end_hour: Schema.Finite,
		timezone: Schema.String,
	}),
)

const computeNextScheduleRunMs = (
	scheduleJson: string,
	afterMs: number,
	endAtMs: number | null,
): number | null => {
	const parsed = Schema.decodeOption(StoredScheduleSpec)(scheduleJson)
	if (parsed._tag === "None") {
		return null
	}
	const spec = parsed.value
	if (spec.type === "once") {
		const target = Date.parse(spec.at)
		if (!Number.isFinite(target) || target <= afterMs) {
			return null
		}
		return endAtMs !== null && target > endAtMs ? null : target
	}
	const nextMs = nextOccurrence(spec.expression, spec.timezone ?? "UTC", afterMs)
	if (nextMs === null) {
		return null
	}
	return endAtMs !== null && nextMs > endAtMs ? null : nextMs
}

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
		readonly maxBytes?: number
		readonly order?: "asc" | "desc"
		readonly types?: ReadonlyArray<string>
	}) => Effect.Effect<SessionEventPage>
	readonly getLatestSeq: () => Effect.Effect<number>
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
	readonly getDetails: () => Effect.Effect<SessionDetailsRecord>
	readonly patchDetails: (
		patch: Partial<SessionDetailsRecord>,
	) => Effect.Effect<SessionDetailsRecord>
	readonly putToolConfirmation: (input: {
		readonly id: string
		readonly turn: number
		readonly tool_use_id: string
		readonly tool_name: string
		readonly server_name?: string | null
		readonly input_json: string
		readonly kind: "confirmation" | "custom_tool"
	}) => Effect.Effect<SessionToolConfirmationRecord>
	readonly getToolConfirmation: (id: string) => Effect.Effect<SessionToolConfirmationRecord | null>
	readonly resolveToolConfirmation: (input: {
		readonly id: string
		readonly status: "approved" | "denied" | "returned" | "cancelled"
		readonly approved?: boolean | null
		readonly result_json?: string | null
	}) => Effect.Effect<SessionToolConfirmationRecord | null>
	readonly listPendingToolConfirmations: (
		turn?: number,
	) => Effect.Effect<ReadonlyArray<SessionToolConfirmationRecord>>
	readonly putSessionOutputs: (input: {
		readonly turn: number
		readonly saved_json: string
		readonly skipped_json: string
	}) => Effect.Effect<SessionOutputRecord>
	readonly getSessionOutputs: (turn: number) => Effect.Effect<SessionOutputRecord | null>
	readonly listSessionOutputs: (options?: {
		readonly order?: "asc" | "desc"
		readonly after_turn?: number
		readonly limit?: number
	}) => Effect.Effect<{
		readonly data: ReadonlyArray<SessionOutputRecord>
		readonly next_cursor: string | null
	}>
	readonly beginModelRequest: (input: {
		readonly request_id: string
		readonly turn: number
		readonly provider: string
		readonly model: string
		readonly pricing_json?: string
	}) => Effect.Effect<SessionModelRequestRecord>
	readonly settleModelRequest: (input: {
		readonly request_id: string
		readonly status: "settled" | "failed"
		readonly input_tokens: number
		readonly output_tokens: number
		readonly total_tokens: number
		readonly cost_micro_usd: number
		readonly priced: boolean
	}) => Effect.Effect<SessionModelRequestRecord | null>
	readonly getModelRequest: (requestId: string) => Effect.Effect<SessionModelRequestRecord | null>
	readonly listModelRequests: (options?: {
		readonly order?: "asc" | "desc"
		readonly after?: number
		readonly limit?: number
	}) => Effect.Effect<{
		readonly data: ReadonlyArray<SessionModelRequestPageItem>
		readonly next_cursor: string | null
	}>
	readonly getUsageSummary: () => Effect.Effect<SessionUsageSummaryRecord>
	readonly claimIdempotency: (input: {
		readonly key_hash: string
		readonly fingerprint: string
		readonly result_json: string
	}) => Effect.Effect<
		| { readonly status: "claimed" }
		| { readonly status: "reused"; readonly result_json: string }
		| { readonly status: "conflict" }
	>
	readonly createSchedule: (
		input: CreateSessionScheduleInput,
	) => Effect.Effect<SessionScheduleRecord>
	readonly getSchedule: (id: string) => Effect.Effect<SessionScheduleRecord | null>
	readonly listSchedules: () => Effect.Effect<ReadonlyArray<SessionScheduleRecord>>
	readonly updateSchedule: (
		id: string,
		patch: UpdateSessionSchedulePatch,
	) => Effect.Effect<SessionScheduleRecord | null>
	readonly deleteSchedule: (id: string) => Effect.Effect<boolean>
	readonly recordScheduleTick: (
		input: RecordScheduleTickInput,
	) => Effect.Effect<SessionScheduleRecord | null>
	readonly createInteraction: (
		input: CreateSessionInteractionInput,
	) => Effect.Effect<SessionInteractionRecord>
	readonly getInteraction: (id: string) => Effect.Effect<SessionInteractionRecord | null>
	readonly listInteractions: (options?: {
		readonly status?: SessionInteractionStatus
		readonly limit?: number
	}) => Effect.Effect<ReadonlyArray<SessionInteractionRecord>>
	readonly resolveInteraction: (
		input: ResolveSessionInteractionInput,
	) => Effect.Effect<ResolveSessionInteractionResult>
	readonly countPendingInteractions: () => Effect.Effect<number>
	readonly scheduleIdleDream: (idleDelayMs: number) => Effect.Effect<number | null>
	readonly cancelIdleDream: () => Effect.Effect<boolean>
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
			return { state, bucket }
		}),
		({ state, bucket }) =>
			Effect.gen(function* () {
				const runtime = yield* RuntimeContext
				const runWith = Effect.runPromiseWith(yield* Effect.context<never>())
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

				const broadcastEventToSockets = (row: SessionEventRow): void => {
					const sockets = state.raw.getWebSockets("session")
					if (sockets.length === 0) {
						return
					}
					const frame = formatSessionWebSocketEventFrame(row)
					for (const socket of sockets) {
						try {
							socket.send(frame)
						} catch {
							// Closed peer socket will be reclaimed by Cloudflare runtime.
						}
					}
				}

				const armRecoveryIfRunning = async (core: SessionCoreState, nowMs: number) => {
					if (core.status === "running") {
						await alarms().cancel(DREAM_JOB_ID)
						await alarms().schedule({
							jobId: RECOVERY_JOB_ID,
							kind: RECOVERY_JOB_KIND,
							dueAt: nowMs + RECOVERY_TICK_INTERVAL_MS,
						})
					} else {
						await alarms().cancel(RECOVERY_JOB_ID)
					}
				}

				const syncScheduleAlarm = async (record: SessionScheduleRecord | null, id: string) => {
					const jobId = `${SCHEDULE_JOB_PREFIX}${id}`
					if (record !== null && record.status === "active" && record.next_run_at_ms !== null) {
						await alarms().schedule({
							jobId,
							kind: SCHEDULE_JOB_KIND,
							dueAt: record.next_run_at_ms,
							payload: { scheduleId: record.id },
						})
					} else {
						await alarms().cancel(jobId)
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
								[DREAM_JOB_KIND]: async () => {
									const core = currentStore.getState()
									if (core.status !== "idle") {
										return
									}
									const row = await currentStore.appendEvent({
										eventId: `sevt_dream_${nowMs}`,
										turn: core.turn,
										type: "session.memory_dream_triggered",
										payload: { triggered_at_ms: nowMs },
									})
									broadcastEventToSockets(row)
								},
								[SCHEDULE_JOB_KIND]: async (job) => {
									const payload = Schema.decodeOption(ScheduleAlarmPayload)(job.payloadJson ?? "")
									if (payload._tag === "None") {
										return
									}
									const schedule = currentStore.getSchedule(payload.value.scheduleId)
									if (schedule === null || schedule.status !== "active") {
										return
									}
									if (schedule.end_at_ms !== null && nowMs >= schedule.end_at_ms) {
										currentStore.recordScheduleTick({
											id: schedule.id,
											fired_at_ms: null,
											next_run_at_ms: null,
											incremented: false,
											completed: true,
										})
										return
									}
									const nextMs = computeNextScheduleRunMs(
										schedule.schedule_json,
										nowMs,
										schedule.end_at_ms,
									)
									const quiet =
										schedule.quiet_hours_json === null
											? null
											: Schema.decodeOption(StoredQuietHours)(schedule.quiet_hours_json)
									if (
										quiet !== null &&
										quiet._tag === "Some" &&
										isInQuietHours(nowMs, quiet.value)
									) {
										const skipped = currentStore.recordScheduleTick({
											id: schedule.id,
											fired_at_ms: null,
											next_run_at_ms: nextMs,
											incremented: false,
											completed: nextMs === null,
										})
										await syncScheduleAlarm(skipped, schedule.id)
										return
									}
									const updated = currentStore.recordScheduleTick({
										id: schedule.id,
										fired_at_ms: nowMs,
										next_run_at_ms: nextMs,
										incremented: true,
										completed: nextMs === null,
									})
									await syncScheduleAlarm(updated, schedule.id)
								},
							})
						}),
					)

				const fetch: NonNullable<Cloudflare.DurableObjectShape["fetch"]> = Effect.gen(function* () {
					const request = yield* HttpServerRequest.HttpServerRequest
					const upgradeHeader = request.headers["upgrade"]
					if (upgradeHeader === undefined || upgradeHeader.toLowerCase() !== "websocket") {
						return HttpServerResponse.text("Expected WebSocket upgrade", { status: 426 })
					}
					const url = new URL(request.url, "http://session.local")
					const afterSeqRaw = url.searchParams.get("after_seq")
					const parsedAfter = afterSeqRaw === null ? 0 : Number.parseInt(afterSeqRaw, 10)
					const afterSeq = Number.isFinite(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0
					const [response, socket] = yield* Cloudflare.upgrade({ tags: ["session"] })
					const replay = store().listEvents({ afterSeq, limit: 200, order: "asc" })
					for (const row of replay.data) {
						yield* socket.send(formatSessionWebSocketEventFrame(row))
					}
					return response
				})

				const webSocketMessage: NonNullable<Cloudflare.DurableObjectShape["webSocketMessage"]> = (
					socket,
					message,
				) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis
						const frame = parseSessionWebSocketFrame(message)
						if (frame === null) {
							yield* socket.send(formatSessionWebSocketErrorFrame("Invalid WebSocket frame."))
							return
						}
						if (frame.type === "ping") {
							yield* socket.send(formatSessionWebSocketPongFrame(nowMs))
							return
						}
						if (frame.type === "subscribe") {
							const replay = store().listEvents({
								afterSeq: frame.after_seq ?? 0,
								limit: 200,
								order: "asc",
							})
							for (const row of replay.data) {
								yield* socket.send(formatSessionWebSocketEventFrame(row))
							}
							return
						}
						const currentStore = store()
						const core = currentStore.getState()
						const row = yield* Effect.promise(() =>
							frame.type === "user.message"
								? currentStore.appendEvent({
										eventId: frame.client_event_id ?? `sevt_ws_${nowMs}`,
										turn: Math.max(1, core.turn),
										type: "user.message",
										payload: { content: [{ type: "text", text: frame.text }] },
									})
								: currentStore.appendEvent({
										eventId: `sevt_ws_tool_${nowMs}`,
										turn: Math.max(1, core.turn),
										type: "user.custom_tool_result",
										payload: {
											custom_tool_use_id: frame.custom_tool_use_id,
											content: frame.content,
											is_error: frame.is_error === true,
										},
									}),
						)
						broadcastEventToSockets(row)
					})

				return {
					fetch,
					alarm,
					webSocketMessage,
					webSocketClose: handleSessionWebSocketClose,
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
					appendEvent: (input) =>
						Effect.promise(async () => {
							const row = await store().appendEvent(input)
							broadcastEventToSockets(row)
							return row
						}),
					listEvents: (options) => Effect.sync(() => store().listEvents(options)),
					getLatestSeq: () => Effect.sync(() => store().getLatestSeq()),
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
					getDetails: () => Effect.sync(() => store().getDetails()),
					patchDetails: (patch) => Effect.sync(() => store().patchDetails(patch)),
					putToolConfirmation: (input) => Effect.sync(() => store().putToolConfirmation(input)),
					getToolConfirmation: (id) => Effect.sync(() => store().getToolConfirmation(id)),
					resolveToolConfirmation: (input) =>
						Effect.sync(() => store().resolveToolConfirmation(input)),
					listPendingToolConfirmations: (turn) =>
						Effect.sync(() => store().listPendingToolConfirmations(turn)),
					putSessionOutputs: (input) => Effect.sync(() => store().putSessionOutputs(input)),
					getSessionOutputs: (turn) => Effect.sync(() => store().getSessionOutputs(turn)),
					listSessionOutputs: (options) => Effect.sync(() => store().listSessionOutputs(options)),
					beginModelRequest: (input) => Effect.sync(() => store().beginModelRequest(input)),
					settleModelRequest: (input) => Effect.sync(() => store().settleModelRequest(input)),
					getModelRequest: (requestId) => Effect.sync(() => store().getModelRequest(requestId)),
					listModelRequests: (options) => Effect.sync(() => store().listModelRequests(options)),
					getUsageSummary: () => Effect.sync(() => store().getUsageSummary()),
					claimIdempotency: (input) => Effect.sync(() => store().claimIdempotency(input)),
					createSchedule: (input) =>
						Effect.promise(async () => {
							const created = store().createSchedule(input)
							await syncScheduleAlarm(created, created.id)
							return created
						}),
					getSchedule: (id) => Effect.sync(() => store().getSchedule(id)),
					listSchedules: () => Effect.sync(() => store().listSchedules()),
					updateSchedule: (id, patch) =>
						Effect.promise(async () => {
							const updated = store().updateSchedule(id, patch)
							await syncScheduleAlarm(updated, id)
							return updated
						}),
					deleteSchedule: (id) =>
						Effect.promise(async () => {
							const deleted = store().deleteSchedule(id)
							if (deleted) {
								await alarms().cancel(`${SCHEDULE_JOB_PREFIX}${id}`)
							}
							return deleted
						}),
					recordScheduleTick: (input) =>
						Effect.promise(async () => {
							const updated = store().recordScheduleTick(input)
							await syncScheduleAlarm(updated, input.id)
							return updated
						}),
					createInteraction: (input) => Effect.sync(() => store().createInteraction(input)),
					getInteraction: (id) => Effect.sync(() => store().getInteraction(id)),
					listInteractions: (options) => Effect.sync(() => store().listInteractions(options)),
					resolveInteraction: (input) => Effect.sync(() => store().resolveInteraction(input)),
					countPendingInteractions: () => Effect.sync(() => store().countPendingInteractions()),
					scheduleIdleDream: (idleDelayMs) =>
						Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
							Effect.promise(() =>
								alarms().schedule({
									jobId: DREAM_JOB_ID,
									kind: DREAM_JOB_KIND,
									dueAt: nowMs + Math.max(1000, idleDelayMs),
								}),
							),
						),
					cancelIdleDream: () => Effect.promise(() => alarms().cancel(DREAM_JOB_ID)),
					erase: () =>
						Effect.promise(async () => {
							store().eraseAll()
							await storage.deleteAlarm()
						}),
				} satisfies SessionObjectShape & Cloudflare.DurableObjectShape
			}),
	),
)
