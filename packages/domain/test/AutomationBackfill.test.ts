import * as Domain from "@alchemy.run/domain"
import * as Backfill from "@alchemy.run/domain/Backfill"
import * as InMemory from "@alchemy.run/domain/InMemory"
import type { Delivery } from "@alchemy.run/domain/Platform"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import { AutomationId, automationRunId } from "../src/Automation/Automation.id.ts"
import { RouteAutomationRunDecision } from "../src/Automation/AutomationRunReport.decisions.ts"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"
import {
	AutomationRunExecutionOpened,
	OpenAutomationRunExecution,
} from "../src/Automation/AutomationRunLifecycle.command.ts"
import { AutomationRunView } from "../src/Automation/AutomationRunView.view.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import {
	AutomationRunCompleted,
	RouteAutomationRun,
} from "../src/Automation/RouteAutomationRun.command.ts"
import { RunAutomation } from "../src/Automation/RunAutomation.command.ts"

class RunLifecycleView extends Domain.View("BackfillRunLifecycle", {
	from: [Automation, AutomationRunControl],
	key: Schema.String,
	keyOf: {
		"automation.run_completed": ({ source }) => source.id,
		"automation_run.execution_opened": ({ event }) => event.automation_id,
	},
	events: [AutomationRunCompleted, AutomationRunExecutionOpened],
	state: Schema.Array(Schema.String),
	initial: [],
	evolve: {
		"automation.run_completed": (state, event) => [...state, `completed ${event.run}`],
		"automation_run.execution_opened": (state) => [...state, "opened"],
	},
}) {}

class BackfillAutomations extends Domain.Model("BackfillAutomations", {
	aggregates: [Automation, AutomationRunControl],
	decisions: [RouteAutomationRunDecision],
	views: [AutomationRunView, RunLifecycleView],
}) {}

it("rebuilds run history and merges sources without losing events after a clock rewind", async () => {
	const id = AutomationId.make("auto_history_rewind")
	const start = Date.parse("2026-01-05T12:00:00.000Z")
	let now = start
	const platform = InMemory.make({ manual: true, now: () => now })
	const history = await Effect.runPromise(
		Effect.gen(function* () {
			const automation = yield* Automation
			const routing = yield* RouteAutomationRunDecision
			const control = yield* AutomationRunControl
			const runs = yield* AutomationRunView
			const lifecycle = yield* RunLifecycleView
			yield* automation.send(
				new CreateAutomation({
					automation_id: id,
					name: "History",
					description: null,
					agent_id: "agent_history",
					agent_version: 1,
					environment_id: "env_history",
					text: "Record the run.",
					schedule: null,
				}),
			)
			const fire = new RunAutomation({ automation_id: id })
			const complete = (run: number) =>
				routing.send(
					new RouteAutomationRun({
						automation_id: id,
						run_id: automationRunId(id, run),
						run,
						trigger: "manual",
						scheduled_at: null,
						revision: 1,
						agent_id: "agent_history",
						agent_version: 1,
						steps: "[]",
						verdict: { _tag: "Completed", result: String(run) },
					}),
				)
			now = start + 10
			yield* automation.send(fire)
			now = start + 25
			yield* control.send(
				new OpenAutomationRunExecution({
					run_id: automationRunId(id, 1),
					automation_id: id,
					trigger: "manual",
					deadline: start + 1000,
				}),
			)
			now = start + 30
			yield* complete(1)
			now = start + 15
			yield* automation.send(fire)
			now = start + 20
			yield* complete(2)
			yield* platform.control.drain

			const ref = Automation.ref(id)
			const journal = yield* automation.get(id)
			const runHistory = yield* runs.list(ref, { order: "asc" })
			return {
				committed: journal.reported,
				runs: runHistory.entries.map(({ event }) => event.run),
				lifecycle: Option.getOrThrow(yield* lifecycle.get(id)),
			}
		}).pipe(
			Effect.scoped,
			Effect.provide(BackfillAutomations.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
		),
	)
	expect(history).toEqual({
		committed: 2,
		runs: [1, 2],
		lifecycle: ["opened", "completed 1", "completed 2"],
	})
})

it.effect("resumes an indexed merge and includes an arrival behind the scan cursor", () =>
	Effect.gen(function* () {
		const target = "view:RunHistory"
		const key = "automation"
		const stored = new Map<string, unknown>()
		const storage: Backfill.Storage = {
			get: <A>(name: string) => Effect.sync(() => stored.get(name) as A | undefined),
			put: (entries) =>
				Effect.sync(() => {
					for (const [name, value] of Object.entries(entries)) {
						stored.set(name, value)
					}
				}),
			delete: (keys) =>
				Effect.sync(() => {
					for (const name of keys) {
						stored.delete(name)
					}
				}),
			list: <A>({
				prefix,
				startAfter,
				limit,
			}: {
				prefix: string
				startAfter?: string
				limit?: number
			}) =>
				Effect.sync(() =>
					[...stored.keys()]
						.filter(
							(name) => name.startsWith(prefix) && (startAfter === undefined || name > startAfter),
						)
						.sort()
						.slice(0, limit)
						.map((name) => [name, stored.get(name) as A] as const),
				),
			exclusive: (effect) => effect,
		}
		const unexpected = () => Effect.die("Unexpected RPC in a pushed backfill")
		const network: Backfill.Network = {
			node: { register: unexpected, child: unexpected, list: unexpected },
			source: { read: unexpected, cursor: unexpected, log: unexpected, handoff: unexpected },
			consumer: { push: unexpected, ready: unexpected, start: unexpected },
			scanner: { scan: unexpected, ready: unexpected, kick: unexpected },
			relay: { run: unexpected },
			run: { begin: unexpected, phase: unexpected, whenReady: unexpected, progress: unexpected },
		}
		const applied: Array<string> = []
		const activate = () =>
			Backfill.makeConsumer(
				storage,
				{ schedule: () => Effect.void },
				network,
				{
					key,
					target: () => target,
					apply: (batch) =>
						Effect.sync(() => {
							for (const delivery of batch) {
								applied.push(String(delivery.event))
							}
						}),
				},
				{ ...Backfill.defaultLimits, apply: 2 },
			)
		const delivery = (stream: string, seq: number, at: number): Delivery => ({
			key,
			source: stream,
			seq,
			origin: "Automation",
			tag: "automation.run_completed",
			event: `${stream}/${seq}`,
			target: { kind: "view", name: "RunHistory" },
			envelope: { id: key, stream, seq, at, commandId: String(seq), correlationId: String(seq) },
		})

		let consumer = activate()
		yield* consumer.push(target, [delivery("left", 1, 30), delivery("left", 2, 10)])
		yield* consumer.push(target, [delivery("right", 1, 25), delivery("right", 2, 50)])
		yield* consumer.ready(target)
		yield* consumer.merge(target)
		yield* consumer.merge(target)
		expect(applied).toEqual([])

		yield* consumer.push(target, [delivery("late", 1, 5), delivery("left", 1, 30)])
		for (let page = 0; page < 10 && applied.length === 0; page++) {
			yield* consumer.merge(target)
		}
		expect(applied).toEqual(["late/1", "right/1"])

		consumer = activate()
		for (let page = 0; page < 20 && (yield* consumer.backfilling(target)); page++) {
			yield* consumer.merge(target)
		}
		expect(yield* consumer.backfilling(target)).toBe(false)
		expect(applied).toEqual(["late/1", "right/1", "left/1", "left/2", "right/2"])
	}),
)
