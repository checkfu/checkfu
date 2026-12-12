import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ScheduleWatchRunner } from "../src/Http/SchedulesHandlers.ts"
import type { ScheduleWatchRunnerService } from "../src/Http/SchedulesHandlers.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface ScheduleJson {
	readonly id: string
	readonly type: "session_schedule"
	readonly session_id: string
	readonly name: string
	readonly schedule:
		| { readonly type: "cron"; readonly expression: string; readonly timezone?: string }
		| { readonly type: "once"; readonly at: string }
	readonly prompt: string
	readonly mode: "continue" | "alongside" | "fresh"
	readonly watch_command: string | null
	readonly background_model: string | null
	readonly quiet_hours: {
		readonly start_hour: number
		readonly end_hour: number
		readonly timezone: string
	} | null
	readonly end_at: string | null
	readonly status: "active" | "paused" | "completed"
	readonly last_watch_hash: string | null
	readonly last_run_at: string | null
	readonly next_run_at: string | null
	readonly run_count: number
	readonly created_at: string
	readonly updated_at: string
}

interface TriggerJson {
	readonly id: string
	readonly session_id: string
	readonly status: "fired" | "skipped_unchanged" | "skipped_quiet_hours"
	readonly watch_hash: string | null
	readonly message_event_id: string | null
}

interface SessionEventJson {
	readonly id: string
	readonly type: string
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

const makeWorld = (options?: { readonly watchRunner?: ScheduleWatchRunnerService }) => {
	const modelCalls: Array<{ readonly modelId: string; readonly lastUserText: string }> = []
	const harness = makePiDurableTestLayer(async (model, context) => {
		const lastUserText = extractLastUserText(context) ?? ""
		modelCalls.push({ modelId: model.id, lastUserText })
		return makeAssistantReply(model, null, `Handled: ${lastUserText}`, 4, 6)
	})
	const layer =
		options?.watchRunner === undefined
			? harness.layer
			: harness.layer.pipe(
					Layer.provideMerge(Layer.succeed(ScheduleWatchRunner, options.watchRunner)),
				)
	const run = async <A, E>(
		body: (ctx: {
			readonly apiFetch: Effect.Success<typeof makeApiHandler>["fetch"]
			readonly call: (
				method: string,
				path: string,
				payload?: unknown,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
			readonly modelCalls: ReadonlyArray<{
				readonly modelId: string
				readonly lastUserText: string
			}>
		}) => Effect.Effect<A, E>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					return yield* body({
						apiFetch,
						modelCalls,
						call: (method, path, payload) =>
							Effect.gen(function* () {
								const res = yield* sendRequest(apiFetch, {
									method,
									path,
									headers: AUTH_HEADERS,
									...(payload === undefined ? {} : { body: payload }),
								})
								return {
									status: res.status,
									body: res.status === 204 ? null : yield* Effect.promise(() => res.json()),
								}
							}),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await harness.closeAll()
		}
	}
	return { run }
}

describe("Session-attached schedules HTTP API", () => {
	it("supports full CRUD lifecycle (create, list, get, pause/resume/edit patch, delete)", async () => {
		await makeWorld().run(({ apiFetch, call }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(apiFetch)
				const base = `/v1/sessions/${session.id}/schedules`

				// Create cron schedule
				const createdRes = yield* call("POST", base, {
					name: "Hourly check",
					schedule: { type: "cron", expression: "0 * * * *", timezone: "UTC" },
					prompt: "Review open pull requests.",
				})
				expect(createdRes.status).toBe(201)
				const created = createdRes.body as ScheduleJson
				expect(created.id).toMatch(/^sched_/u)
				expect(created.type).toBe("session_schedule")
				expect(created.session_id).toBe(session.id)
				expect(created.name).toBe("Hourly check")
				expect(created.schedule).toEqual({
					type: "cron",
					expression: "0 * * * *",
					timezone: "UTC",
				})
				expect(created.mode).toBe("continue")
				expect(created.status).toBe("active")
				expect(created.run_count).toBe(0)
				expect(created.last_run_at).toBeNull()
				expect(created.next_run_at).not.toBeNull()

				// Create second one-shot schedule
				const nowMs = yield* Clock.currentTimeMillis
				const futureIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60 * 60 * 1000))
				const secondRes = yield* call("POST", base, {
					name: "Follow-up reminder",
					schedule: { type: "once", at: futureIso },
					prompt: "Check release health.",
					mode: "alongside",
				})
				expect(secondRes.status).toBe(201)
				const second = secondRes.body as ScheduleJson
				expect(second.mode).toBe("alongside")
				expect(second.schedule).toEqual({ type: "once", at: futureIso })

				// List schedules
				const listRes = yield* call("GET", base)
				expect(listRes.status).toBe(200)
				const listed = listRes.body as {
					readonly data: ReadonlyArray<ScheduleJson>
					readonly next_page: string | null
				}
				expect(listed.data.map((item) => item.id).toSorted()).toEqual(
					[created.id, second.id].toSorted(),
				)
				expect(listed.next_page).toBeNull()

				// Retrieve single schedule
				const getRes = yield* call("GET", `${base}/${created.id}`)
				expect(getRes.status).toBe(200)
				expect(getRes.body).toEqual(created)

				// Pause via PATCH clears next_run_at
				const pausedRes = yield* call("PATCH", `${base}/${created.id}`, {
					status: "paused",
				})
				expect(pausedRes.status).toBe(200)
				const paused = pausedRes.body as ScheduleJson
				expect(paused.status).toBe("paused")
				expect(paused.next_run_at).toBeNull()

				// Resume & edit via PATCH recomputes next_run_at
				const resumedRes = yield* call("PATCH", `${base}/${created.id}`, {
					name: "Daily check",
					prompt: "Summarize nightly build status.",
					schedule: { type: "cron", expression: "30 9 * * *", timezone: "America/New_York" },
					status: "active",
				})
				expect(resumedRes.status).toBe(200)
				const resumed = resumedRes.body as ScheduleJson
				expect(resumed.name).toBe("Daily check")
				expect(resumed.prompt).toBe("Summarize nightly build status.")
				expect(resumed.schedule).toEqual({
					type: "cron",
					expression: "30 9 * * *",
					timezone: "America/New_York",
				})
				expect(resumed.status).toBe("active")
				expect(resumed.next_run_at).not.toBeNull()

				// Delete schedule
				const deleteRes = yield* call("DELETE", `${base}/${created.id}`)
				expect(deleteRes.status).toBe(200)
				expect(deleteRes.body).toEqual({
					id: created.id,
					type: "session_schedule_deleted",
				})

				// Subsequent GET / DELETE return 404
				expect((yield* call("GET", `${base}/${created.id}`)).status).toBe(404)
				expect((yield* call("DELETE", `${base}/${created.id}`)).status).toBe(404)
			}),
		)
	})

	it("validates cron expressions, IANA timezones, and future once timestamps", async () => {
		await makeWorld().run(({ apiFetch, call }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(apiFetch)
				const base = `/v1/sessions/${session.id}/schedules`

				// Invalid cron syntax
				const badCron = yield* call("POST", base, {
					name: "Bad cron",
					schedule: { type: "cron", expression: "not a cron", timezone: "UTC" },
					prompt: "Run.",
				})
				expect(badCron.status).toBe(400)

				// Unmatchable cron date (Feb 31)
				const impossibleCron = yield* call("POST", base, {
					name: "Feb 31",
					schedule: { type: "cron", expression: "0 0 31 2 *", timezone: "UTC" },
					prompt: "Run.",
				})
				expect(impossibleCron.status).toBe(400)

				// Invalid IANA timezone on cron schedule
				const badTz = yield* call("POST", base, {
					name: "Bad timezone",
					schedule: { type: "cron", expression: "0 9 * * *", timezone: "Mars/Olympus_Mons" },
					prompt: "Run.",
				})
				expect(badTz.status).toBe(400)

				// Offset timezone rejected (must be named IANA timezone)
				const offsetTz = yield* call("POST", base, {
					name: "Offset timezone",
					schedule: { type: "cron", expression: "0 9 * * *", timezone: "+02:00" },
					prompt: "Run.",
				})
				expect(offsetTz.status).toBe(400)

				// Past once timestamp rejected
				const nowMs = yield* Clock.currentTimeMillis
				const pastIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 60_000))
				const pastOnce = yield* call("POST", base, {
					name: "Past once",
					schedule: { type: "once", at: pastIso },
					prompt: "Too late.",
				})
				expect(pastOnce.status).toBe(400)

				// Invalid quiet_hours timezone rejected
				const badQuietTz = yield* call("POST", base, {
					name: "Bad quiet tz",
					schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
					prompt: "Run.",
					quiet_hours: { start_hour: 22, end_hour: 7, timezone: "Invalid/Zone" },
				})
				expect(badQuietTz.status).toBe(400)
			}),
		)
	})

	it("fires in continue mode, appends prompt to the session, increments run_count, and sets last_run_at", async () => {
		await makeWorld().run(({ apiFetch, call, modelCalls }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(apiFetch)
				const base = `/v1/sessions/${session.id}/schedules`

				const createdRes = yield* call("POST", base, {
					name: "Status sweep",
					schedule: { type: "cron", expression: "0 * * * *", timezone: "UTC" },
					prompt: "Check service health metrics.",
					mode: "continue",
				})
				expect(createdRes.status).toBe(201)
				const schedule = createdRes.body as ScheduleJson

				const triggerRes = yield* call("POST", `${base}/${schedule.id}/trigger`)
				expect(triggerRes.status).toBe(200)
				const triggered = triggerRes.body as TriggerJson
				expect(triggered.id).toBe(schedule.id)
				expect(triggered.session_id).toBe(session.id)
				expect(triggered.status).toBe("fired")
				expect(triggered.message_event_id).toBeTruthy()

				yield* waitForSession(
					apiFetch,
					session.id,
					(current) => current.status === "idle" && current.turn === 1,
					"scheduled continue turn did not settle",
				)

				const updatedRes = yield* call("GET", `${base}/${schedule.id}`)
				expect(updatedRes.status).toBe(200)
				const updated = updatedRes.body as ScheduleJson
				expect(updated.run_count).toBe(1)
				expect(updated.last_run_at).not.toBeNull()

				const eventsRes = yield* call("GET", `/v1/sessions/${session.id}/events`)
				expect(eventsRes.status).toBe(200)
				const events = (eventsRes.body as { readonly data: ReadonlyArray<SessionEventJson> }).data
				const userMessage = events.find((e) => e.id === triggered.message_event_id)
				expect(userMessage?.type).toBe("user.message")
				expect(userMessage?.content?.[0]?.text).toBe("Check service health metrics.")
				expect(modelCalls.map((c) => c.lastUserText)).toEqual(["Check service health metrics."])
			}),
		)
	})

	it("runs zero-LLM watch_command diffing: fires on first run, skips unchanged output, and fires with output when changed", async () => {
		const outputs = ["build=green rev=101\n", "build=green rev=101\n", "build=red rev=102\n"]
		const watchedCommands: Array<{ readonly sessionId: string; readonly command: string }> = []
		let tick = 0
		const watchRunner: ScheduleWatchRunnerService = {
			runWatchCommand: (input) =>
				Effect.sync(() => {
					watchedCommands.push(input)
					const stdout = outputs[tick] ?? ""
					tick += 1
					return { stdout, exitCode: 0 }
				}),
		}

		await makeWorld({ watchRunner }).run(({ apiFetch, call, modelCalls }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(apiFetch)
				const base = `/v1/sessions/${session.id}/schedules`

				const createdRes = yield* call("POST", base, {
					name: "Build watcher",
					schedule: { type: "cron", expression: "*/15 * * * *", timezone: "UTC" },
					prompt: "Investigate any build status changes.",
					watch_command: "cat /tmp/build-status.txt",
				})
				expect(createdRes.status).toBe(201)
				const schedule = createdRes.body as ScheduleJson
				expect(schedule.watch_command).toBe("cat /tmp/build-status.txt")

				// Tick 1: first run records watch_hash and wakes the model
				const firstRes = yield* call("POST", `${base}/${schedule.id}/trigger`)
				expect(firstRes.status).toBe(200)
				const first = firstRes.body as TriggerJson
				expect(first.status).toBe("fired")
				expect(first.watch_hash).toMatch(/^[0-9a-f]{64}$/u)
				expect(first.message_event_id).toBeTruthy()
				yield* waitForSession(
					apiFetch,
					session.id,
					(current) => current.status === "idle" && current.turn === 1,
					"watch tick 1 did not settle",
				)

				const afterFirst = (yield* call("GET", `${base}/${schedule.id}`)).body as ScheduleJson
				expect(afterFirst.run_count).toBe(1)
				expect(afterFirst.last_watch_hash).toBe(first.watch_hash)

				// Tick 2: identical stdout skips without waking model or incrementing run_count
				const secondRes = yield* call("POST", `${base}/${schedule.id}/trigger`)
				expect(secondRes.status).toBe(200)
				const second = secondRes.body as TriggerJson
				expect(second.status).toBe("skipped_unchanged")
				expect(second.watch_hash).toBe(first.watch_hash)
				expect(second.message_event_id).toBeNull()

				const afterSecond = (yield* call("GET", `${base}/${schedule.id}`)).body as ScheduleJson
				expect(afterSecond.run_count).toBe(1)
				expect(modelCalls).toHaveLength(1)

				// Tick 3: changed stdout fires and appends <watch_command_output>
				const thirdRes = yield* call("POST", `${base}/${schedule.id}/trigger`)
				expect(thirdRes.status).toBe(200)
				const third = thirdRes.body as TriggerJson
				expect(third.status).toBe("fired")
				expect(third.watch_hash).not.toBe(first.watch_hash)
				expect(third.message_event_id).toBeTruthy()
				yield* waitForSession(
					apiFetch,
					session.id,
					(current) => current.status === "idle" && current.turn === 2,
					"watch tick 3 did not settle",
				)

				const afterThird = (yield* call("GET", `${base}/${schedule.id}`)).body as ScheduleJson
				expect(afterThird.run_count).toBe(2)
				expect(afterThird.last_watch_hash).toBe(third.watch_hash)
				expect(modelCalls).toHaveLength(2)

				const eventsRes = yield* call("GET", `/v1/sessions/${session.id}/events`)
				const events = (eventsRes.body as { readonly data: ReadonlyArray<SessionEventJson> }).data
				const thirdMsg = events.find((e) => e.id === third.message_event_id)
				const thirdText = thirdMsg?.content?.[0]?.text ?? ""
				expect(thirdText).toContain("Investigate any build status changes.")
				expect(thirdText).toContain("<watch_command_output>")
				expect(thirdText).toContain("build=red rev=102")
				expect(thirdText).toContain("</watch_command_output>")

				expect(watchedCommands).toEqual([
					{ sessionId: session.id, command: "cat /tmp/build-status.txt" },
					{ sessionId: session.id, command: "cat /tmp/build-status.txt" },
					{ sessionId: session.id, command: "cat /tmp/build-status.txt" },
				])
			}),
		)
	})

	it("skips firing during configured quiet_hours without waking the model or incrementing run_count", async () => {
		await makeWorld().run(({ apiFetch, call, modelCalls }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(apiFetch)
				const base = `/v1/sessions/${session.id}/schedules`

				const nowMs = yield* Clock.currentTimeMillis
				const nowUtcHour = DateTime.toParts(DateTime.makeUnsafe(nowMs)).hour
				const quietWindow = {
					start_hour: (nowUtcHour + 23) % 24,
					end_hour: (nowUtcHour + 2) % 24,
					timezone: "UTC",
				}

				const createdRes = yield* call("POST", base, {
					name: "Quiet routine",
					schedule: { type: "cron", expression: "0 * * * *", timezone: "UTC" },
					prompt: "Do not disturb during quiet hours.",
					quiet_hours: quietWindow,
				})
				expect(createdRes.status).toBe(201)
				const schedule = createdRes.body as ScheduleJson
				expect(schedule.quiet_hours).toEqual(quietWindow)

				const triggerRes = yield* call("POST", `${base}/${schedule.id}/trigger`)
				expect(triggerRes.status).toBe(200)
				const triggered = triggerRes.body as TriggerJson
				expect(triggered).toEqual({
					id: schedule.id,
					session_id: session.id,
					status: "skipped_quiet_hours",
					watch_hash: null,
					message_event_id: null,
				})

				const afterSkip = (yield* call("GET", `${base}/${schedule.id}`)).body as ScheduleJson
				expect(afterSkip.run_count).toBe(0)
				expect(afterSkip.last_run_at).toBeNull()
				expect(modelCalls).toHaveLength(0)

				// Move quiet_hours away from current UTC hour and confirm firing succeeds
				const outsideWindow = {
					start_hour: (nowUtcHour + 4) % 24,
					end_hour: (nowUtcHour + 6) % 24,
					timezone: "UTC",
				}
				expect(
					(yield* call("PATCH", `${base}/${schedule.id}`, { quiet_hours: outsideWindow })).status,
				).toBe(200)

				const firedRes = yield* call("POST", `${base}/${schedule.id}/trigger`)
				expect(firedRes.status).toBe(200)
				expect((firedRes.body as TriggerJson).status).toBe("fired")
				yield* waitForSession(
					apiFetch,
					session.id,
					(current) => current.status === "idle" && current.turn === 1,
					"post-quiet-hours turn did not settle",
				)
				expect(modelCalls).toHaveLength(1)
			}),
		)
	})

	it("forks a child session in alongside mode and opens a fresh session in fresh mode", async () => {
		await makeWorld().run(({ apiFetch, call }) =>
			Effect.gen(function* () {
				const parentSession = yield* createIdleSession(apiFetch)
				const base = `/v1/sessions/${parentSession.id}/schedules`

				// 1. alongside mode forks a child session
				const alongsideRes = yield* call("POST", base, {
					name: "Parallel audit",
					schedule: { type: "cron", expression: "0 6 * * *", timezone: "UTC" },
					prompt: "Run parallel dependency audit.",
					mode: "alongside",
				})
				expect(alongsideRes.status).toBe(201)
				const alongsideSched = alongsideRes.body as ScheduleJson

				const alongsideTriggerRes = yield* call("POST", `${base}/${alongsideSched.id}/trigger`)
				expect(alongsideTriggerRes.status).toBe(200)
				const alongsideTrigger = alongsideTriggerRes.body as TriggerJson
				expect(alongsideTrigger.status).toBe("fired")
				expect(alongsideTrigger.session_id).not.toBe(parentSession.id)

				yield* waitForSession(
					apiFetch,
					alongsideTrigger.session_id,
					(current) => current.status === "idle" && current.turn === 1,
					"alongside forked session turn did not settle",
				)

				const forkedSessionRes = yield* call("GET", `/v1/sessions/${alongsideTrigger.session_id}`)
				expect(forkedSessionRes.status).toBe(200)
				expect(forkedSessionRes.body).toMatchObject({
					id: alongsideTrigger.session_id,
					title: "Parallel audit (scheduled)",
				})

				// Parent session still has 0 turns
				const parentAfterAlongside = yield* call("GET", `/v1/sessions/${parentSession.id}`)
				expect(parentAfterAlongside.body).toMatchObject({ turn: 0 })

				// 2. fresh mode opens an independent session (honoring background_model)
				const freshRes = yield* call("POST", base, {
					name: "Fresh digest",
					schedule: { type: "cron", expression: "0 8 * * *", timezone: "UTC" },
					prompt: "Generate fresh morning digest.",
					mode: "fresh",
					background_model: "gpt-4o-mini",
				})
				expect(freshRes.status).toBe(201)
				const freshSched = freshRes.body as ScheduleJson

				const freshTriggerRes = yield* call("POST", `${base}/${freshSched.id}/trigger`)
				expect(freshTriggerRes.status).toBe(200)
				const freshTrigger = freshTriggerRes.body as TriggerJson
				expect(freshTrigger.status).toBe("fired")
				expect(freshTrigger.session_id).not.toBe(parentSession.id)
				expect(freshTrigger.session_id).not.toBe(alongsideTrigger.session_id)

				yield* waitForSession(
					apiFetch,
					freshTrigger.session_id,
					(current) => current.status === "idle" && current.turn === 1,
					"fresh session turn did not settle",
				)

				const freshSessionRes = yield* call("GET", `/v1/sessions/${freshTrigger.session_id}`)
				expect(freshSessionRes.status).toBe(200)
				expect(freshSessionRes.body).toMatchObject({
					id: freshTrigger.session_id,
					title: "Fresh digest",
				})

				const freshEventsRes = yield* call("GET", `/v1/sessions/${freshTrigger.session_id}/events`)
				const freshEvents = (
					freshEventsRes.body as { readonly data: ReadonlyArray<SessionEventJson> }
				).data
				expect(
					freshEvents.some(
						(e) =>
							e.type === "user.message" &&
							e.content?.[0]?.text === "Generate fresh morning digest.",
					),
				).toBe(true)
			}),
		)
	})
})
