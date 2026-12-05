import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { WorkflowActionDispatch } from "../src/Automation/WorkflowActionDispatch.aggregate.ts"

it.live("proves that each workflow action admits only one dispatch", () =>
	Effect.gen(function* () {
		const report = yield* Prove.report(WorkflowActionDispatch, {
			source: new URL("../src/Automation/WorkflowActionDispatch.aggregate.ts", import.meta.url),
			suggest: false,
		})
		expect(Prove.proved(report), Prove.render(report)).toBe(true)
		expect(report.transitions.map(({ name }) => name)).toEqual([
			"OnlyAnUnclaimedActionCanBeClaimed",
			"ClaimedActionsStayClaimed",
		])
		expect(report.agreement.compared).toBeGreaterThan(0)
		expect(report.agreement.differs).toEqual([])
	}).pipe(Effect.provide(NodeServices.layer)),
)
