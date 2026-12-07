import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { Automation, AutomationStateSnapshot } from "../src/Automation/Automation.aggregate.ts"
import { AutomationCreated } from "../src/Automation/CreateAutomation.command.ts"
import { AutomationRunFailed } from "../src/Automation/RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "../src/Automation/RecordAutomationRunStarted.command.ts"
import { AutomationUpdated } from "../src/Automation/UpdateAutomation.command.ts"

const createdBeforeDescriptions = {
	_tag: "automation.created",
	name: "Morning report",
	agent_id: "agent_1",
	agent_version: 1,
	environment_id: "env_1",
	text: "Write the morning report.",
	schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
	metadata: "{}",
}

describe("automation event decoding", () => {
	it("requires the description and pinned version when decoding a creation", () => {
		const decode = Schema.decodeUnknownSync(AutomationCreated)
		expect(() => decode(createdBeforeDescriptions)).toThrow()
		expect(() =>
			decode({ ...createdBeforeDescriptions, description: null, agent_version: null }),
		).toThrow()
		expect(decode({ ...createdBeforeDescriptions, description: null })).toMatchObject({
			agent_version: 1,
			graph: "",
			polling: "",
		})
	})

	it("replays committed updates without a graph or polling", () => {
		expect(
			Schema.decodeUnknownSync(AutomationUpdated)({
				...createdBeforeDescriptions,
				_tag: "automation.updated",
				description: null,
				revision: 2,
				activation: 0,
				rescheduled: false,
			}),
		).toMatchObject({ agent_version: 1, graph: "", polling: "" })
	})

	it("restores version 3 snapshots and keeps saved schedule and polling progress", () => {
		const decode = Schema.decodeUnknownSync(AutomationStateSnapshot)
		const encode = Schema.encodeSync(AutomationStateSnapshot)
		const {
			schedule_once_at: _scheduleOnceAt,
			schedule_retry_at: _scheduleRetryAt,
			polling: _polling,
			poll_cursor: _cursor,
			poll_cursor_for: _cursorFor,
			poll_requested_at: _pollRequestedAt,
			poll_settled_at: _pollSettledAt,
			...snapshot
		} = {
			...Automation.definition.initial,
			status: "active",
			agent_version: 1,
		}
		expect(decode({ schema_version: 3, state: snapshot })).toMatchObject({
			schedule_once_at: 0,
			schedule_retry_at: 0,
			polling: "",
			poll_cursor: null,
			poll_cursor_for: "",
			poll_requested_at: 0,
			poll_settled_at: 0,
		})

		const scheduled = decode({
			schema_version: 3,
			state: { ...snapshot, schedule_once_at: 20_000 },
		})
		expect(decode(encode(scheduled)).schedule_once_at).toBe(20_000)

		const polling = '{"url":"https://example.com/items","interval_seconds":60}'
		const restored = decode({
			schema_version: 3,
			state: {
				...snapshot,
				schedule_retry_at: 20_000,
				polling,
				poll_cursor: "next-page",
				poll_requested_at: 18_000,
				poll_settled_at: 16_000,
			},
		})
		expect(restored).toMatchObject({
			schedule_retry_at: 20_000,
			polling,
			poll_cursor: "next-page",
			poll_cursor_for: polling,
			poll_requested_at: 18_000,
			poll_settled_at: 16_000,
		})
		const withoutCursorOwner = { ...restored, poll_cursor_for: "" }
		expect(decode(encode(withoutCursorOwner))).toEqual(withoutCursorOwner)
	})

	it("requires the pinned agent when decoding a run outcome", () => {
		const fields = { run: 1, trigger: "manual", scheduled_at: null }
		const started = { ...fields, _tag: "automation.run_started", session_id: "sess_auto_1_1" }
		const failed = {
			...fields,
			_tag: "automation.run_failed",
			error: { type: "agent_unavailable", message: "The agent is archived." },
		}
		expect(() => Schema.decodeUnknownSync(AutomationRunStarted)(started)).toThrow()
		expect(() => Schema.decodeUnknownSync(AutomationRunFailed)(failed)).toThrow()
	})
})
