import { MAX_AUTOMATION_FIRINGS_PER_MINUTE, MAX_IDENTIFIER_LENGTH } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { Automation, AutomationStateSnapshot } from "../src/Automation/Automation.aggregate.ts"
import { AutomationId } from "../src/Automation/Automation.id.ts"
import { decodeRecordedSteps } from "../src/Automation/AutomationRunLifecycle.command.ts"
import {
	AUTOMATION_FIRING_WINDOW_MS,
	automationFiringLimit,
} from "../src/Automation/AutomationFiringLimits.ts"
import {
	AutomationVersionView,
	automationVersionKey,
} from "../src/Automation/AutomationVersionView.view.ts"
import { AutomationCreated } from "../src/Automation/CreateAutomation.command.ts"
import { AutomationRunFailed } from "../src/Automation/RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "../src/Automation/RecordAutomationRunStarted.command.ts"
import { AutomationFired } from "../src/Automation/RunAutomation.command.ts"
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
	it("reads root-only recovery firings and join steps written before branch recovery", () => {
		const firing = {
			_tag: "automation.fired",
			run: 8,
			trigger: "manual",
			scheduled_at: null,
			session_id: "sess_legacy_recovery",
			recovery: { from: 6, position: 2, node: "fetch", revision: 1 },
		}
		expect(Schema.decodeUnknownSync(AutomationFired)(firing).recovery).toEqual(firing.recovery)

		const step = {
			node: "join",
			type: "parallel",
			exit: "out",
			branch_exits: { first: "out", second: "out" },
			output: { first: { status: "succeeded", result: "ready" }, second: { status: "skipped" } },
		}
		expect(decodeRecordedSteps([JSON.stringify(step)])).toEqual([step])
	})

	it("reads both older pins and explicitly absent defaults in a creation", () => {
		const decode = Schema.decodeUnknownSync(AutomationCreated)
		expect(() => decode(createdBeforeDescriptions)).toThrow()
		const withoutDefaults = {
			agent_id: "",
			agent_version: 0,
			environment_id: "",
			text: null,
		}
		expect(
			decode({ ...createdBeforeDescriptions, description: null, ...withoutDefaults }),
		).toMatchObject(withoutDefaults)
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
			session_inputs: "",
			platform_triggers: "",
			schedule: saved.schedule,
		})
		const source = Automation.ref(AutomationId.make("auto_history"))
		const eventEnvelope = (seq: number) => ({
			id: source.id,
			stream: `Automation/${source.id}`,
			seq,
			at: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
			commandId: `history-${seq}`,
			correlationId: `history-${seq}`,
		})
		const first = {
			name: "Automation" as const,
			event: created,
			source,
			key: automationVersionKey(source.id, 1),
			envelope: eventEnvelope(1),
		}
		const version = AutomationVersionView.evolve(null, first)
		expect(version).toMatchObject({ revision: 1, agent_version: 1, text: saved.text })
		expect(AutomationVersionView.evolve(version, first)).toEqual(version)
		expect(
			AutomationVersionView.evolve(null, {
				...first,
				event: updated,
				key: automationVersionKey(source.id, 2),
				envelope: eventEnvelope(2),
			}),
		).toMatchObject({ revision: 2, agent_version: 2, text: "Review the morning notes." })
	})

	it("decodes historical updates with omitted metadata and with Session and platform settings", () => {
		const { metadata: _metadata, ...saved } = createdBeforeDescriptions
		const decode = Schema.decodeUnknownSync(AutomationUpdated)
		const update = {
			...saved,
			_tag: "automation.updated",
			description: null,
			revision: 2,
			activation: 0,
			rescheduled: false,
		}
		expect(decode(update)).toMatchObject({
			metadata: "",
			session_inputs: "",
			platform_triggers: "",
		})
		const configured = {
			metadata: '{"source":"fixture"}',
			session_inputs: '{"approvals":"wait"}',
			platform_triggers: '[{"event":"session.status_idled"}]',
		}
		expect(decode({ ...update, ...configured })).toMatchObject(configured)
	})

	it("restores v0.0.2 snapshots with their firing limit, pending report and poll cursor", () => {
		const decode = Schema.decodeUnknownSync(AutomationStateSnapshot)
		const encode = Schema.encodeSync(AutomationStateSnapshot)
		const polling = '{"url":"https://example.com/items","every_seconds":60}'
		const firstFiring = 10_000
		const runs = MAX_AUTOMATION_FIRINGS_PER_MINUTE + 4
		const restored = decode({
			schema_version: 1,
			state: {
				status: "active",
				runs,
				reported: runs - 3,
				pending_runs: [runs - 1],
				routed_runs: [runs - 1, runs],
				recent_firings: Array.from(
					{ length: MAX_AUTOMATION_FIRINGS_PER_MINUTE },
					(_, index) => firstFiring + index,
				),
				last_scheduled_at: 0,
				activation: 1,
				revision: 2,
				agent_id: "agent_1",
				agent_version: 2,
				environment_id: "env_1",
				schedule_expression: "",
				schedule_timezone: "",
				polling,
				poll_cursor: "next-page",
				poll_requested_at: 13_000,
				poll_settled_at: 12_000,
				created_at: 9000,
				updated_at: 11_000,
				archived_at: null,
			},
		})
		expect(restored).toMatchObject({
			workspace_id: "ws_default",
			runs,
			reported: runs - 3,
			reported_out_of_order: true,
			firing_window_start: firstFiring,
			firing_window_count: MAX_AUTOMATION_FIRINGS_PER_MINUTE,
			schedule_once_at: 0,
			schedule_retry_at: 0,
			agent_version: 2,
			revision: 2,
			polling,
			poll_cursor: "next-page",
			poll_cursor_for: polling,
			poll_requested_at: 13_000,
			poll_settled_at: 12_000,
		})
		expect(automationFiringLimit(restored, firstFiring + AUTOMATION_FIRING_WINDOW_MS - 1)).toBe(
			"per_minute",
		)
		expect(automationFiringLimit(restored, firstFiring + AUTOMATION_FIRING_WINDOW_MS)).toBeNull()
		const snapshot = encode(restored)
		expect(snapshot.schema_version).toBe(3)
		expect(decode(snapshot)).toEqual(restored)
	})

	it("round-trips version 3 snapshots cleanly", () => {
		const decode = Schema.decodeUnknownSync(AutomationStateSnapshot)
		const encode = Schema.encodeSync(AutomationStateSnapshot)
		const state = {
			...Automation.definition.initial,
			status: "active" as const,
			agent_id: "agent_1",
			agent_version: 1,
			environment_id: "env_1",
			schedule_once_at: 20_000,
			polling: '{"url":"https://example.com/items","interval_seconds":60}',
			poll_cursor: "next-page",
			poll_cursor_for: '{"url":"https://example.com/items","interval_seconds":60}',
			poll_requested_at: 18_000,
			poll_settled_at: 16_000,
		}
		expect(decode(encode(state))).toEqual(state)
	})

	it("preserves retained resource IDs from a decoded snapshot in update events", () => {
		const decode = Schema.decodeUnknownSync(AutomationStateSnapshot)
		const encode = Schema.encodeSync(AutomationStateSnapshot)
		const suffix = "x".repeat(MAX_IDENTIFIER_LENGTH)
		const restored = decode(
			encode({
				...Automation.definition.initial,
				status: "active",
				revision: 1,
				agent_id: `agent_${suffix}`,
				agent_version: 1,
				environment_id: `env_${suffix}`,
			}),
		)
		const { _tag: _createdTag, ...saved } = createdBeforeDescriptions
		const updated = new AutomationUpdated({
			...saved,
			description: null,
			schedule: null,
			revision: 2,
			activation: 0,
			rescheduled: false,
			agent_id: restored.agent_id,
			agent_version: restored.agent_version,
			environment_id: restored.environment_id,
		})
		const decodeUpdate = Schema.decodeUnknownSync(AutomationUpdated)
		expect(decodeUpdate(Schema.encodeSync(AutomationUpdated)(updated))).toMatchObject({
			agent_id: restored.agent_id,
			agent_version: restored.agent_version,
			environment_id: restored.environment_id,
		})
	})

	it("reads older run outcomes and explicitly absent Agent pins", () => {
		const fields = { run: 1, trigger: "manual", scheduled_at: null }
		const started = { ...fields, _tag: "automation.run_started", session_id: "sess_auto_1_1" }
		const failed = {
			...fields,
			_tag: "automation.run_failed",
			error: { type: "agent_unavailable", message: "The agent is archived." },
		}
		expect(() => Schema.decodeUnknownSync(AutomationRunStarted)(started)).toThrow()
		expect(() => Schema.decodeUnknownSync(AutomationRunFailed)(failed)).toThrow()
		expect(
			Schema.decodeUnknownSync(AutomationRunFailed)({
				...failed,
				agent_id: null,
				agent_version: null,
			}),
		).toMatchObject({ agent_id: null, agent_version: null })
	})
})
