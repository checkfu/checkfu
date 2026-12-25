import { encodeAutomationPolling } from "@checkfu/domain/Automation"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeAlarmJobs } from "../src/Sqlite/AlarmJobs.ts"
import { encodeAutomationScheduleJson } from "../src/Workflow/AutomationRunRecords.ts"
import { makeAutomationStore } from "../src/Workflow/AutomationStore.ts"
import { previousReleaseCalls } from "../src/Workflow/PreviousRelease.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

it("arms an automation that an API Worker of the release before writes and arms call by call", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeAutomationStore(sql)
		const alarms = makeAlarmJobs(sql, { setAlarm: () => {} })
		const calls = previousReleaseCalls(() => alarms)
		const now = Date.now()
		const at = now + 3_600_000
		store.upsertConfig({
			automationId: "auto_old_worker",
			tenantId: "ws_acme",
			name: "Old worker",
			status: "active",
			graphJson: "",
		})
		store.patchDetails({
			schedule_json: encodeAutomationScheduleJson({ type: "once", at }),
			polling_json: encodeAutomationPolling({
				url: "https://example.com/items",
				every_seconds: 300,
			}),
		})
		expect(alarms.list()).toEqual([])
		await Effect.runPromise(
			Effect.gen(function* () {
				const due = () =>
					alarms.list().map(({ kind, dueAt, payloadJson }) => [kind, dueAt, payloadJson])
				const schedule = ["automation_schedule_tick", at, JSON.stringify({ scheduledAt: at })]
				yield* calls.armPolling(now + 300_000)
				yield* calls.armNextSchedule(at)
				expect(due()).toEqual([["automation_poll_tick", now + 300_000, "null"], schedule])
				yield* calls.armPolling(now + 600_000)
				expect(due()).toEqual([["automation_poll_tick", now + 300_000, "null"], schedule])
				yield* calls.armPolling(now + 60_000)
				expect(due()).toEqual([["automation_poll_tick", now + 60_000, "null"], schedule])
			}),
		)
	} finally {
		close()
	}
})
