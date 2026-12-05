import * as Prove from "@alchemy.run/domain/Prove"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	StartWorkflowAgentRevisionDecision,
	StartWorkflowChildDecision,
} from "../src/Automation/WorkflowDelegation.decisions.ts"

it.each([
	{
		name: "child admission",
		decision: StartWorkflowChildDecision,
		rules: ["AChildStartsOnlyAtAnOpenParentStep", "AChildFiringRecordsItsOwnerInTheSameDecision"],
		standing: "Bounded",
	},
	{
		name: "agent revision",
		decision: StartWorkflowAgentRevisionDecision,
		rules: ["ARevisionStartsOnlyTheNextOwnedTurn"],
		standing: "Proved",
	},
])(
	"checks ownership of $name",
	async ({ decision, rules, standing }) => {
		const report = await Effect.runPromise(
			Prove.decisionReport(decision, {
				source: new URL("../src/Automation/WorkflowDelegation.decisions.ts", import.meta.url),
			}).pipe(Effect.provide(NodeServices.layer)),
		)
		const description = Prove.renderDecision(report)
		expect(report.accepted, description).toBe(true)
		expect(report.schema._tag, description).toBe(standing)
		for (const { verdict } of report.rules) {
			expect(verdict._tag, description).toBe(standing)
		}
		if (report.schema._tag === "Bounded") {
			// The pinned prover enumerates short firing and pending-run histories.
			expect(report.schema.reason, description).toContain(
				"recent_firings was tried with up to 2 items",
			)
			expect(report.schema.reason, description).toContain(
				"pending_runs was tried with up to 2 items",
			)
		}
		expect(
			report.rules.filter(({ kind }) => kind === "decision").map(({ name }) => name),
			description,
		).toEqual(rules)
	},
	480_000,
)
