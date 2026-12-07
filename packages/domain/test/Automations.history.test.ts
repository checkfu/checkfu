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
	graph: "",
	polling: "",
}

describe("automation event decoding", () => {
	it("requires the description and pinned version when decoding a creation", () => {
		const decode = Schema.decodeUnknownSync(AutomationCreated)
		expect(() => decode(createdBeforeDescriptions)).toThrow()
		expect(() =>
			decode({ ...createdBeforeDescriptions, description: null, agent_version: null }),
		).toThrow()
		expect(decode({ ...createdBeforeDescriptions, description: null }).agent_version).toBe(1)
	})

	it("reads v0.0.2 creation and update events for a scheduled Automation without a graph or polling", () => {
		const { graph: _graph, polling: _polling, ...saved } = createdBeforeDescriptions
		const created = Schema.decodeUnknownSync(AutomationCreated)({ ...saved, description: null })
		const updated = Schema.decodeUnknownSync(AutomationUpdated)({
			...saved,
			_tag: "automation.updated",
			description: "Use the revised notes.",
			text: "Review the morning notes.",
			agent_version: 2,
			revision: 2,
			activation: 0,
			rescheduled: false,
		})
		expect(created).toMatchObject({
			agent_version: 1,
			graph: "",
			polling: "",
			schedule: saved.schedule,
		})
		expect(updated).toMatchObject({
			text: "Review the morning notes.",
			agent_version: 2,
			revision: 2,
			graph: "",
			polling: "",
			schedule: saved.schedule,
		})
	})

	it("round-trips version 3 snapshots cleanly", () => {
		const decode = Schema.decodeUnknownSync(AutomationStateSnapshot)
		const encode = Schema.encodeSync(AutomationStateSnapshot)
		const state = {
			...Automation.definition.initial,
			status: "active" as const,
			agent_version: 1,
			schedule_once_at: 20_000,
			polling: '{"url":"https://example.com/items","interval_seconds":60}',
			poll_cursor: "next-page",
			poll_cursor_for: '{"url":"https://example.com/items","interval_seconds":60}',
			poll_requested_at: 18_000,
			poll_settled_at: 16_000,
		}
		expect(decode(encode(state))).toEqual(state)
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
