import * as Domain from "@alchemy.run/domain"
import type * as Policy from "@alchemy.run/domain/Policy"
import * as Effect from "effect/Effect"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationView } from "./AutomationView.view.ts"
import { AutomationFired } from "./RunAutomation.command.ts"

export class StartAutomationRun extends Domain.Policy("StartAutomationRun", {
	from: AutomationView,
	on: [AutomationFired],
}) {}

export type RunTrigger = Pick<
	Policy.TriggerOf<typeof StartAutomationRun>,
	"source" | "state" | "event"
>

export class EnsureAutomationRunStarted extends Domain.Policy("EnsureAutomationRunStarted", {
	from: Automation,
	on: [AutomationFired],
}) {}

type StartRun<R> = (trigger: RunTrigger) => Effect.Effect<void, never, R>

export const ensureAutomationRunStarted = <Setup, Run>(
	run: Effect.Effect<StartRun<Run>, never, Setup>,
) =>
	Effect.gen(function* () {
		const views = yield* AutomationView
		const start = yield* run
		return Effect.fn(function* ({
			source,
			envelope,
			event,
		}: Policy.TriggerOf<typeof EnsureAutomationRunStarted>) {
			yield* views
				.get(source, {
					atLeast: { stream: envelope.stream, version: envelope.seq },
				})
				.pipe(Effect.orDie)
			const page = yield* views.list(source, {
				where: { _tag: "automation.fired", run: event.run },
				take: 1,
			})
			const fired = page.entries[0]
			if (fired === undefined || fired.state === null) {
				return yield* Effect.die(
					new Error("The projected firing is missing its Automation inputs."),
				)
			}
			yield* start({ source, event, state: fired.state })
		})
	})
