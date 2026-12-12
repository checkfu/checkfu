import {
	isInQuietHours,
	isUsableCronSchedule,
	isValidIanaTimezone,
	nextOccurrence,
} from "@checkfu/domain/Schedule"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, ScheduleId, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import type {
	QuietHours,
	ScheduleMode,
	ScheduleSpec,
	SessionScheduleSnapshot,
} from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import type { SessionScheduleRecord } from "../Session/SessionStore.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

export interface ScheduleWatchRunnerService {
	readonly runWatchCommand: (input: {
		readonly sessionId: string
		readonly command: string
	}) => Effect.Effect<{ readonly stdout: string; readonly exitCode: number }>
}

export class ScheduleWatchRunner extends Context.Service<
	ScheduleWatchRunner,
	ScheduleWatchRunnerService
>()("@checkfu/api/ScheduleWatchRunner") {}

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
		start_hour: Schema.Int,
		end_hour: Schema.Int,
		timezone: Schema.String,
	}),
)

const sha256Hex = async (text: string): Promise<string> => {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
	)
	let out = ""
	for (const byte of digest) {
		out += byte.toString(16).padStart(2, "0")
	}
	return out
}

const validateScheduleSpec = Effect.fnUntraced(function* (
	spec: ScheduleSpec,
	nowMs: number,
	endAtMs: number | null,
) {
	if (spec.type === "cron") {
		const tz = spec.timezone ?? "UTC"
		if (!isValidIanaTimezone(tz)) {
			return yield* reject(400, `Unknown IANA timezone: ${tz}`)
		}
		if (!isUsableCronSchedule(spec.expression, tz)) {
			return yield* reject(400, `Invalid or unmatchable cron expression: ${spec.expression}`)
		}
		const nextMs = nextOccurrence(spec.expression, tz, nowMs)
		if (nextMs === null) {
			return yield* reject(400, `Cron expression has no future occurrence: ${spec.expression}`)
		}
		return endAtMs !== null && nextMs > endAtMs ? null : nextMs
	}
	const targetMs = Date.parse(spec.at)
	if (!Number.isFinite(targetMs)) {
		return yield* reject(400, `Invalid ISO 8601 timestamp for once schedule: ${spec.at}`)
	}
	if (targetMs <= nowMs) {
		return yield* reject(400, "One-shot schedule timestamp must be in the future.")
	}
	return endAtMs !== null && targetMs > endAtMs ? null : targetMs
})

const validateQuietHours = Effect.fnUntraced(function* (quietHours: QuietHours | null | undefined) {
	if (quietHours === null || quietHours === undefined) {
		return
	}
	if (!isValidIanaTimezone(quietHours.timezone)) {
		return yield* reject(400, `Unknown IANA timezone in quiet_hours: ${quietHours.timezone}`)
	}
})

const computeNextRunFromStored = (
	scheduleJson: string,
	afterMs: number,
	endAtMs: number | null,
): number | null => {
	const parsed = Schema.decodeOption(StoredScheduleSpec)(scheduleJson)
	if (Option.isNone(parsed)) {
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

const toResource = (record: SessionScheduleRecord): SessionScheduleSnapshot => {
	const specOption = Schema.decodeOption(StoredScheduleSpec)(record.schedule_json)
	const schedule: ScheduleSpec = Option.isSome(specOption)
		? specOption.value.type === "cron"
			? {
					type: "cron",
					expression: specOption.value.expression,
					...(specOption.value.timezone === undefined
						? {}
						: { timezone: specOption.value.timezone }),
				}
			: { type: "once", at: specOption.value.at }
		: { type: "cron", expression: "0 * * * *", timezone: "UTC" }
	const quietOption =
		record.quiet_hours_json === null
			? Option.none()
			: Schema.decodeOption(StoredQuietHours)(record.quiet_hours_json)
	return {
		id: ScheduleId.make(record.id),
		type: "session_schedule",
		session_id: SessionId.make(record.session_id),
		name: record.name,
		schedule,
		prompt: record.prompt,
		mode: record.mode,
		watch_command: record.watch_command,
		background_model: record.background_model,
		quiet_hours: Option.isSome(quietOption) ? quietOption.value : null,
		end_at: record.end_at_ms === null ? null : DateTime.makeUnsafe(record.end_at_ms),
		status: record.status,
		last_watch_hash: record.last_watch_hash,
		last_run_at: record.last_run_at_ms === null ? null : DateTime.makeUnsafe(record.last_run_at_ms),
		next_run_at: record.next_run_at_ms === null ? null : DateTime.makeUnsafe(record.next_run_at_ms),
		run_count: record.run_count,
		created_at: DateTime.makeUnsafe(record.created_at_ms),
		updated_at: DateTime.makeUnsafe(record.updated_at_ms),
	}
}

export const SessionSchedulesLive = HttpApiBuilder.group(
	CheckfuApi,
	"session_schedules",
	(handlers) =>
		Effect.gen(function* () {
			const runner = yield* SessionRunner
			const sessionClient = yield* SessionClient
			const random = yield* SecureRandom.SecureRandom
			const watchRunner = Option.getOrUndefined(yield* Effect.serviceOption(ScheduleWatchRunner))
			const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
			return handlers
				.handle("create", ({ params, payload }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* runner.getSession(params.session_id, workspaceId)
							if (session === null) {
								return yield* reject(404, `Session not found: ${params.session_id}`)
							}
							const nowMs = yield* Clock.currentTimeMillis
							const endAtMs =
								payload.end_at === undefined || payload.end_at === null
									? null
									: DateTime.toEpochMillis(payload.end_at)
							yield* validateQuietHours(payload.quiet_hours)
							const nextRunAtMs = yield* validateScheduleSpec(payload.schedule, nowMs, endAtMs)
							const scheduleId = ScheduleId.make(yield* randomId(random, "sched"))
							const mode: ScheduleMode = payload.mode ?? "continue"
							const created = yield* sessionClient.forSession(params.session_id).createSchedule({
								id: scheduleId,
								session_id: params.session_id,
								name: payload.name,
								schedule_json: JSON.stringify(payload.schedule),
								prompt: payload.prompt,
								mode,
								watch_command: payload.watch_command ?? null,
								background_model: payload.background_model ?? null,
								quiet_hours_json:
									payload.quiet_hours === undefined || payload.quiet_hours === null
										? null
										: JSON.stringify(payload.quiet_hours),
								end_at_ms: endAtMs,
								next_run_at_ms: nextRunAtMs,
							})
							return toResource(created)
						}),
					),
				)
				.handle("list", ({ params, query }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* runner.getSession(params.session_id, workspaceId)
							if (session === null) {
								return yield* reject(404, `Session not found: ${params.session_id}`)
							}
							const all = yield* sessionClient.forSession(params.session_id).listSchedules()
							const ordered = query.order === "asc" ? [...all].reverse() : [...all]
							const limit = Math.max(1, Math.min(100, query.limit ?? 20))
							const page = ordered.slice(0, limit)
							return {
								data: page.map(toResource),
								next_page: null,
							}
						}),
					),
				)
				.handle("get", ({ params }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* runner.getSession(params.session_id, workspaceId)
							if (session === null) {
								return yield* reject(404, `Session not found: ${params.session_id}`)
							}
							const found = yield* sessionClient
								.forSession(params.session_id)
								.getSchedule(params.schedule_id)
							if (found === null) {
								return yield* reject(404, `Session schedule not found: ${params.schedule_id}`)
							}
							return toResource(found)
						}),
					),
				)
				.handle("update", ({ params, payload }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* runner.getSession(params.session_id, workspaceId)
							if (session === null) {
								return yield* reject(404, `Session not found: ${params.session_id}`)
							}
							const existing = yield* sessionClient
								.forSession(params.session_id)
								.getSchedule(params.schedule_id)
							if (existing === null) {
								return yield* reject(404, `Session schedule not found: ${params.schedule_id}`)
							}
							const nowMs = yield* Clock.currentTimeMillis
							const endAtMs =
								payload.end_at === undefined
									? existing.end_at_ms
									: payload.end_at === null
										? null
										: DateTime.toEpochMillis(payload.end_at)
							yield* validateQuietHours(payload.quiet_hours)
							let nextRunAtMs = existing.next_run_at_ms
							if (payload.schedule !== undefined) {
								nextRunAtMs = yield* validateScheduleSpec(payload.schedule, nowMs, endAtMs)
							} else if (payload.status === "active" && existing.status !== "active") {
								nextRunAtMs = computeNextRunFromStored(existing.schedule_json, nowMs, endAtMs)
							} else if (payload.status === "paused") {
								nextRunAtMs = null
							}
							const updated = yield* sessionClient
								.forSession(params.session_id)
								.updateSchedule(params.schedule_id, {
									...(payload.name === undefined ? {} : { name: payload.name }),
									...(payload.schedule === undefined
										? {}
										: { schedule_json: JSON.stringify(payload.schedule) }),
									...(payload.prompt === undefined ? {} : { prompt: payload.prompt }),
									...(payload.mode === undefined ? {} : { mode: payload.mode }),
									...(payload.watch_command === undefined
										? {}
										: { watch_command: payload.watch_command }),
									...(payload.background_model === undefined
										? {}
										: { background_model: payload.background_model }),
									...(payload.quiet_hours === undefined
										? {}
										: {
												quiet_hours_json:
													payload.quiet_hours === null ? null : JSON.stringify(payload.quiet_hours),
											}),
									...(payload.end_at === undefined ? {} : { end_at_ms: endAtMs }),
									...(payload.status === undefined ? {} : { status: payload.status }),
									next_run_at_ms: nextRunAtMs,
								})
							if (updated === null) {
								return yield* reject(404, `Session schedule not found: ${params.schedule_id}`)
							}
							return toResource(updated)
						}),
					),
				)
				.handle("delete", ({ params }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* runner.getSession(params.session_id, workspaceId)
							if (session === null) {
								return yield* reject(404, `Session not found: ${params.session_id}`)
							}
							const deleted = yield* sessionClient
								.forSession(params.session_id)
								.deleteSchedule(params.schedule_id)
							if (!deleted) {
								return yield* reject(404, `Session schedule not found: ${params.schedule_id}`)
							}
							return {
								id: params.schedule_id,
								type: "session_schedule_deleted" as const,
							}
						}),
					),
				)
				.handle("trigger", ({ params }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* runner.getSession(params.session_id, workspaceId)
							if (session === null) {
								return yield* reject(404, `Session not found: ${params.session_id}`)
							}
							const schedule = yield* sessionClient
								.forSession(params.session_id)
								.getSchedule(params.schedule_id)
							if (schedule === null) {
								return yield* reject(404, `Session schedule not found: ${params.schedule_id}`)
							}
							const nowMs = yield* Clock.currentTimeMillis
							const nextMs = computeNextRunFromStored(
								schedule.schedule_json,
								nowMs,
								schedule.end_at_ms,
							)

							// 1. Quiet hours check
							if (schedule.quiet_hours_json !== null) {
								const quiet = Schema.decodeOption(StoredQuietHours)(schedule.quiet_hours_json)
								if (Option.isSome(quiet) && isInQuietHours(nowMs, quiet.value)) {
									yield* sessionClient.forSession(params.session_id).recordScheduleTick({
										id: schedule.id,
										fired_at_ms: null,
										next_run_at_ms: nextMs,
										incremented: false,
									})
									return {
										id: params.schedule_id,
										session_id: params.session_id,
										status: "skipped_quiet_hours" as const,
										watch_hash: schedule.last_watch_hash,
										message_event_id: null,
									}
								}
							}

							// 2. Zero-LLM watch_command diff check
							let watchHash: string | null = schedule.last_watch_hash
							let watchOutput: string | null = null
							if (schedule.watch_command !== null && watchRunner !== undefined) {
								const watchResult = yield* watchRunner.runWatchCommand({
									sessionId: params.session_id,
									command: schedule.watch_command,
								})
								watchHash = yield* Effect.promise(() => sha256Hex(watchResult.stdout))
								watchOutput = watchResult.stdout
								if (schedule.last_watch_hash !== null && watchHash === schedule.last_watch_hash) {
									yield* sessionClient.forSession(params.session_id).recordScheduleTick({
										id: schedule.id,
										fired_at_ms: null,
										next_run_at_ms: nextMs,
										watch_hash: watchHash,
										incremented: false,
									})
									return {
										id: params.schedule_id,
										session_id: params.session_id,
										status: "skipped_unchanged" as const,
										watch_hash: watchHash,
										message_event_id: null,
									}
								}
							}

							// 3. Resolve target session according to mode (continue | alongside | fresh)
							let targetSessionId: SessionId = params.session_id
							if (schedule.mode === "alongside") {
								const childId = SessionId.make(yield* randomId(random, "sess"))
								const forked = yield* runner.forkSession({
									source_session_id: params.session_id,
									new_session_id: childId,
									workspace_id: workspaceId,
									title: `${schedule.name} (scheduled)`,
								})
								if (forked !== null) {
									targetSessionId = childId
								}
							} else if (schedule.mode === "fresh") {
								const freshId = SessionId.make(yield* randomId(random, "sess"))
								const meta = yield* sessionClient.forSession(params.session_id).getMeta()
								yield* runner.openSession({
									session_id: freshId,
									workspace_id: workspaceId,
									agent_id: session.agent_id,
									agent_version: session.agent_version,
									environment_id: session.environment_id,
									harness: "pi",
									model: schedule.background_model ?? (meta.model || "claude-sonnet-4-6"),
									title: schedule.name,
									metadata_json: JSON.stringify({ schedule_id: schedule.id }),
									resources: [],
									mcp_server_credentials: [],
									machine_credentials: [],
									vault_ids: [],
								})
								targetSessionId = freshId
							}

							const promptText =
								watchOutput === null
									? schedule.prompt
									: `${schedule.prompt}\n\n<watch_command_output>\n${watchOutput}\n</watch_command_output>`

							const sent = yield* runner.sendUserMessage({
								session_id: targetSessionId,
								workspace_id: workspaceId,
								text: promptText,
							})
							if (sent.status !== "ok") {
								return yield* reject(409, `Could not deliver scheduled turn: ${sent.status}`)
							}

							yield* sessionClient.forSession(params.session_id).recordScheduleTick({
								id: schedule.id,
								fired_at_ms: nowMs,
								next_run_at_ms: nextMs,
								watch_hash: watchHash,
								incremented: true,
								completed: nextMs === null && schedule.schedule_json.includes('"once"'),
							})

							if (webhookEvents !== undefined) {
								yield* webhookEvents.publish({
									event_id: yield* randomId(random, "whevt"),
									event_type: "session.schedule_fired",
									resource_type: "session_schedule",
									resource_id: schedule.id,
									occurred_at: nowMs,
									workspace_id: WorkspaceId.make(workspaceId ?? DEFAULT_WORKSPACE_ID),
									data: {
										session_id: targetSessionId,
									},
								})
							}

							return {
								id: params.schedule_id,
								session_id: targetSessionId,
								status: "fired" as const,
								watch_hash: watchHash,
								message_event_id: sent.event.eventId,
							}
						}),
					),
				)
		}),
)
