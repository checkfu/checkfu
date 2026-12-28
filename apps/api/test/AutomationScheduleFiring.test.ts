import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type {
	StartAutomationRunInput,
	StartAutomationRunResult,
} from "../src/Workflow/AutomationRunExecutorService.ts"
import { makeAlarmJobs } from "../src/Sqlite/AlarmJobs.ts"
import { encodeAutomationScheduleJson } from "../src/Workflow/AutomationRunRecords.ts"
import {
	fireScheduleTick,
	scheduleRearm,
	scheduleTick,
} from "../src/Workflow/AutomationScheduleFiring.ts"
import { makeAutomationStore, scheduleJob } from "../src/Workflow/AutomationStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const DUE = Date.UTC(2026, 0, 5, 14, 0, 0)
const HOUR = 3_600_000
const hourly = JSON.stringify({ type: "cron", expression: "0 * * * *", timezone: "UTC" })
const once = JSON.stringify({ type: "once", at: DUE })
const started = { status: "started", run_id: "arun_auto_1_1", run_number: 1 } as const

describe("a schedule alarm that came due", () => {
	it("fires an active cron schedule and finds the next occurrence after its slot", () => {
		expect(
			scheduleTick({ status: "active", scheduleJson: hourly, scheduledAt: DUE, nowMs: DUE + 10 }),
		).toEqual({ fire: true, following: DUE + HOUR })
	})

	it("skips occurrences that passed while the alarm was late", () => {
		const nowMs = DUE + 2 * HOUR + 1
		expect(
			scheduleTick({ status: "active", scheduleJson: hourly, scheduledAt: DUE, nowMs }),
		).toEqual({ fire: true, following: DUE + 3 * HOUR })
	})

	it("fires a one-time schedule only at its own instant", () => {
		expect(
			scheduleTick({ status: "active", scheduleJson: once, scheduledAt: DUE, nowMs: DUE }),
		).toEqual({ fire: true, following: null })
		expect(
			scheduleTick({ status: "active", scheduleJson: once, scheduledAt: DUE - HOUR, nowMs: DUE }),
		).toEqual({ fire: false })
	})

	it("starts nothing for an Automation that is paused, archived or has no schedule", () => {
		for (const status of ["paused", "archived"] as const) {
			expect(scheduleTick({ status, scheduleJson: hourly, scheduledAt: DUE, nowMs: DUE })).toEqual({
				fire: false,
			})
		}
		expect(
			scheduleTick({ status: "active", scheduleJson: null, scheduledAt: DUE, nowMs: DUE }),
		).toEqual({ fire: false })
	})
})

describe("the schedule alarm after a firing", () => {
	const following = DUE + HOUR

	it("moves to the next occurrence once the slot started its run or already had one", () => {
		for (const result of [started, { status: "duplicate", run_id: "arun_auto_1_1" }] as const) {
			expect(scheduleRearm({ started: result, scheduledAt: DUE, following, nowMs: DUE })).toEqual({
				type: "arm",
				dueAt: following,
				scheduledAt: following,
			})
			expect(
				scheduleRearm({ started: result, scheduledAt: DUE, following: null, nowMs: DUE }),
			).toEqual({
				type: "exhausted",
			})
		}
	})

	it("retries a slot refused for capacity until the next occurrence is due", () => {
		const refused = (retry_at_ms: number) => ({ status: "at_capacity", retry_at_ms }) as const
		expect(
			scheduleRearm({ started: refused(DUE + 5000), scheduledAt: DUE, following, nowMs: DUE }),
		).toEqual({
			type: "arm",
			dueAt: DUE + 5000,
			scheduledAt: DUE,
		})
		expect(
			scheduleRearm({
				started: refused(DUE + 5000),
				scheduledAt: DUE,
				following: null,
				nowMs: DUE,
			}),
		).toEqual({ type: "arm", dueAt: DUE + 5000, scheduledAt: DUE })
		expect(
			scheduleRearm({ started: refused(following), scheduledAt: DUE, following, nowMs: DUE }),
		).toEqual({
			type: "arm",
			dueAt: following,
			scheduledAt: following,
		})
	})

	it("tries a slot whose start failed again, ever later, until the next occurrence is due", () => {
		const waits: Array<number> = []
		let nowMs = DUE
		while (nowMs < following) {
			const rearm = scheduleRearm({ started: "failed", scheduledAt: DUE, following, nowMs })
			if (rearm.type !== "arm") {
				throw new Error(`The slot was given up: ${rearm.type}.`)
			}
			expect(rearm.scheduledAt).toBe(rearm.dueAt === following ? following : DUE)
			waits.push((rearm.dueAt - nowMs) / 60_000)
			nowMs = rearm.dueAt
		}
		expect(waits).toEqual([1, 1, 2, 4, 8, 15, 15, 14])
	})

	it("keeps the next occurrence when the workspace is paused", () => {
		expect(
			scheduleRearm({
				started: { status: "workspace_paused", deleting: false },
				scheduledAt: DUE,
				following,
				nowMs: DUE,
			}),
		).toEqual({ type: "arm", dueAt: following, scheduledAt: following })
		expect(
			scheduleRearm({ started: "failed", scheduledAt: DUE, following: null, nowMs: DUE }),
		).toEqual({
			type: "retry",
		})
	})

	it("keeps a one-time slot of a paused workspace, waiting longer each time up to 15 minutes", () => {
		const minute = 60_000
		const paused = { status: "workspace_paused", deleting: false } as const
		const waits: Array<number> = []
		let nowMs = DUE
		for (let tries = 0; tries < 7; tries++) {
			const rearm = scheduleRearm({ started: paused, scheduledAt: DUE, following: null, nowMs })
			if (rearm.type !== "arm") {
				throw new Error(`The slot was given up: ${rearm.type}.`)
			}
			expect(rearm.scheduledAt).toBe(DUE)
			waits.push((rearm.dueAt - nowMs) / minute)
			nowMs = rearm.dueAt
		}
		expect(waits).toEqual([1, 1, 2, 4, 8, 15, 15])
		expect(
			scheduleRearm({
				started: { ...paused, deleting: true },
				scheduledAt: DUE,
				following: null,
				nowMs: DUE,
			}),
		).toEqual({ type: "stop" })
	})

	it("is not armed again for an Automation paused, archived or deleted meanwhile", () => {
		for (const status of ["paused", "archived", "not_found"] as const) {
			expect(
				scheduleRearm({ started: { status }, scheduledAt: DUE, following, nowMs: DUE }),
			).toEqual({
				type: "stop",
			})
		}
	})
})

describe("firing a schedule alarm", () => {
	const fire = (
		scheduleJson: string | null,
		start: (input: StartAutomationRunInput) => Effect.Effect<StartAutomationRunResult>,
	) => {
		const calls: Array<StartAutomationRunInput> = []
		const rearm = Effect.runSync(
			fireScheduleTick((input) => {
				calls.push(input)
				return start(input)
			})({
				automationId: "auto_1",
				workspaceId: "wrk_1",
				status: "active",
				scheduleJson,
				scheduledAt: DUE,
			}),
		)
		return { calls, rearm }
	}

	it("starts a scheduled run for its slot", () => {
		const { calls, rearm } = fire(once, () => Effect.succeed(started))
		expect(calls).toEqual([
			{
				automation_id: "auto_1",
				workspace_id: "wrk_1",
				trigger_type: "schedule",
				scheduled_at: DUE,
			},
		])
		expect(rearm).toEqual({ type: "exhausted" })
	})

	it("starts nothing when the schedule was removed", () => {
		expect(fire(null, () => Effect.succeed(started))).toEqual({
			calls: [],
			rearm: { type: "stop" },
		})
	})

	it("treats a start that dies as a failed start", () => {
		expect(fire(once, () => Effect.die(new Error("unavailable"))).rearm).toEqual({ type: "retry" })
		const cron = fire(hourly, () => Effect.die(new Error("unavailable")))
		expect(cron.rearm).toMatchObject({ type: "arm" })
	})
})

it("keeps a due run that waits to start through an edit and an unpause that leave its schedule", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		const due = Date.UTC(2026, 0, 5, 14)
		const hour = 3_600_000
		let now = due - 60_000
		const store = makeAutomationStore(sql, () => now)
		const alarms = makeAlarmJobs(sql, { setAlarm: () => {} })
		const armed = () => alarms.list().map(({ dueAt, payloadJson }) => [dueAt, payloadJson])
		const slot = (at: number) => JSON.stringify({ scheduledAt: at })
		const definition = (name: string, expression: string) => ({
			name,
			description: null,
			agent_id: "",
			agent_version: 0,
			environment_id: "",
			text: "",
			schedule_json: encodeAutomationScheduleJson({ type: "cron", expression, timezone: "UTC" }),
			graph_json: "",
			polling_json: null,
			platform_config_json: null,
			session_inputs_json: "{}",
		})
		const hourly = "0 * * * *"
		store.create({
			automationId: "auto_kept",
			workspace: "ws_acme",
			parentSessionId: null,
			scheduleCron: hourly,
			metadata: "{}",
			definition: definition("Hourly", hourly),
			marks: {},
		})
		expect(armed()).toEqual([[due, slot(due)]])
		const edit = (revision: number, name: string, expression: string) =>
			expect(
				store.publishRevision({
					workspace: "ws_acme",
					revision,
					scheduleCron: expression,
					allowArchived: true,
					definition: definition(name, expression),
				}).kind,
			).toBe("committed")

		// The Automation is at its limit of runs, so the slot is asked again a little later.
		now = due + 1000
		await alarms.schedule(scheduleJob(now + 5000, due))
		edit(1, "Renamed", hourly)
		store.setPauseReason(null)
		expect(armed()).toEqual([[now + 5000, slot(due)]])

		edit(2, "Renamed", "30 * * * *")
		expect(armed()).toEqual([[due + hour / 2, slot(due + hour / 2)]])
		await alarms.cancel("automation:schedule-tick")
		edit(3, "Renamed again", "30 * * * *")
		expect(armed()).toEqual([[due + hour / 2, slot(due + hour / 2)]])
		store.setPauseReason("manual")
		now = due + hour
		store.setPauseReason(null)
		expect(armed()).toEqual([[due + 1.5 * hour, slot(due + 1.5 * hour)]])
	} finally {
		close()
	}
})

it("arms a one-time slot at its original instant if creation or publication crosses the deadline", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		let now = DUE + 1
		const store = makeAutomationStore(sql, () => now)
		const alarms = makeAlarmJobs(sql, { setAlarm: () => {} })
		const definition = (at: number) => ({
			name: "Once",
			description: null,
			agent_id: "",
			agent_version: 0,
			environment_id: "",
			text: "",
			schedule_json: encodeAutomationScheduleJson({ type: "once", at }),
			graph_json: "",
			polling_json: null,
			platform_config_json: null,
			session_inputs_json: "{}",
		})
		const assertSlot = (at: number) =>
			expect(alarms.list().map(({ dueAt, payloadJson }) => [dueAt, payloadJson])).toEqual([
				[at, JSON.stringify({ scheduledAt: at })],
			])
		store.create({
			automationId: "auto_boundary",
			workspace: "ws_acme",
			parentSessionId: null,
			scheduleCron: null,
			metadata: "{}",
			definition: definition(DUE),
			marks: {},
		})
		assertSlot(DUE)
		now += HOUR
		expect(
			store.publishRevision({
				workspace: "ws_acme",
				revision: 1,
				scheduleCron: null,
				allowArchived: true,
				definition: definition(DUE + HOUR),
			}).kind,
		).toBe("committed")
		assertSlot(DUE + HOUR)
		await alarms.cancel("automation:schedule-tick")
		store.setPauseReason("manual")
		store.setPauseReason(null, DUE + HOUR)
		assertSlot(DUE + HOUR)
		await alarms.cancel("automation:schedule-tick")
		store.setPauseReason("schedule_exhausted")
		store.setPauseReason(null)
		expect(alarms.list()).toEqual([])
	} finally {
		close()
	}
})
