import { AutomationId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
import { makeRunSettlement } from "../src/Workflow/AutomationRunSettlement.ts"
import type { StoredRunTrigger } from "../src/Workflow/AutomationRunRecords.ts"

const automationId = AutomationId.make("auto_sessions")
const workspaceId = WorkspaceId.make("ws_sessions")
const key = JSON.stringify(["recent", "agent_1", "completed"])
const before = { after: "p", pending: ["waiting", "ready"] }
const earlier = { after: "z", pending: ["waiting"] }
const later = { after: "a", pending: [] }

const open = (cut?: "end" | "commit" | "reply") => {
	const cluster = makeAutomationClientMemory(Date.now, { autoFireAlarms: false })
	const store = cluster.automationStoreFor(automationId)
	store.upsertConfig({
		automationId,
		tenantId: workspaceId,
		name: "Sessions",
		status: "active",
		graphJson: "{}",
	})
	store.setSessionCursor(key, JSON.stringify(before))
	const noop = () => Effect.void
	const { settleRunOutcome, settleRun } = makeRunSettlement({
		automations: {
			forRun: (id) => {
				const run = cluster.service.forRun(id)
				return {
					...run,
					endRun: (finish) =>
						Effect.gen(function* () {
							const ended = yield* run.endRun(finish)
							if (cut === "end") {
								cut = undefined
								return yield* Effect.die(new Error("Lost acknowledgement"))
							}
							return ended
						}),
				}
			},
			forAutomation: (id) => {
				const automation = cluster.service.forAutomation(id)
				return {
					...automation,
					commitSessionCursor: (...args) =>
						Effect.gen(function* () {
							if (cut === "commit") {
								cut = undefined
								return yield* Effect.die(new Error("Object still updating"))
							}
							yield* automation.commitSessionCursor(...args)
							if (cut === "reply") {
								cut = undefined
								return yield* Effect.die(new Error("Lost acknowledgement"))
							}
						}),
				}
			},
		},
		recordRunListing: noop,
		publishWebhook: noop,
		notifyParentOfSettlement: noop,
		sendPlatformEvent: noop,
		requestCancel: () => Effect.succeed({ cancelled: true }),
	})
	cluster.setDriver({ resumeAfterWait: noop, settleRun })
	const start = (position: typeof before, isInlineBranch = false) => {
		const admission = store.admitRun({})
		if (!admission.admitted) {
			throw new Error("Run not admitted")
		}
		const { runId, runNumber } = admission
		const trigger: StoredRunTrigger = {
			run: runNumber ?? 1,
			trigger_type: "manual",
			automation_name: "Sessions",
			automation_revision: 1,
			scheduled_at: null,
			agent_id: null,
			agent_version: null,
			environment_id: null,
			text: null,
			session_id: "s",
			is_inline_branch: isInlineBranch,
		}
		const params = {
			runId,
			workspaceId,
			automationId,
			createdAt: Date.now(),
			trigger,
			isInlineBranch,
		}
		const run = cluster.runStoreFor(runId)
		run.initRun({
			runId,
			automationId,
			tenantId: workspaceId,
			triggerJson: JSON.stringify(trigger),
			graphJson: "{}",
			details: {
				position_json: JSON.stringify({
					session_cursors: { [key]: position },
					session_cursor_starts: { [key]: { step: "recent", position: before } },
				}),
			},
		})
		const details = run.getDetails()
		return {
			finish: (cancel = false) =>
				Effect.runPromise(
					settleRunOutcome(
						params,
						cancel ? "cancelled" : "completed",
						cancel ? "cancelled" : "succeeded",
						{ public_status: cancel ? "cancelled" : "succeeded" },
						null,
						{ details, steps: [] },
					),
				),
			replay: () => cluster.fireRunAlarm(runId, Date.now() + 120_000),
		}
	}
	return {
		start,
		close: cluster.close,
		active: () => store.activeRunCount(),
		read: () => store.getSessionCursor(key),
		set: (position: typeof before) => store.setSessionCursor(key, JSON.stringify(position)),
	}
}

it.each([true, false])(
	"keeps the first committed page of overlapping reads (later first %s)",
	async (reverse) => {
		const db = open()
		try {
			const a = db.start(earlier)
			const b = db.start(later)
			const [first, second] = reverse ? ([b, a] as const) : ([a, b] as const)
			expect(await first.finish()).toBe(true)
			expect(await second.finish()).toBe(true)
			expect(db.read()).toBe(JSON.stringify(reverse ? later : earlier))
		} finally {
			db.close()
		}
	},
)
it("a cancellation wins against a late success and inline paths never commit", async () => {
	const db = open()
	try {
		const a = db.start(earlier)
		expect(await a.finish(true)).toBe(true)
		expect(await a.finish()).toBe(false)
		expect(db.read()).toBe(JSON.stringify(before))
		expect(await db.start(later, true).finish()).toBe(true)
		expect(db.read()).toBe(JSON.stringify(before))
	} finally {
		db.close()
	}
})
it("settlement replay preserves progress made on pending sessions alone", async () => {
	const db = open("reply")
	try {
		const a = db.start(earlier)
		expect(await a.finish()).toBe(true)
		db.set({ ...earlier, pending: [] })
		await a.replay()
		expect(db.read()).toBe(JSON.stringify({ ...earlier, pending: [] }))
	} finally {
		db.close()
	}
})

it.each(["end", "commit"] as const)(
	"an alarm delivers a winning page after a lost %s",
	async (cut) => {
		const db = open(cut)
		try {
			const a = db.start(later)
			if (cut === "end") {
				await expect(a.finish()).rejects.toThrow("Lost acknowledgement")
			} else {
				expect(await a.finish()).toBe(true)
				expect(db.active()).toBe(0)
			}
			expect(db.read()).toBe(JSON.stringify(before))
			await a.replay()
			expect(db.read()).toBe(JSON.stringify(later))
			expect(db.active()).toBe(0)
		} finally {
			db.close()
		}
	},
)
