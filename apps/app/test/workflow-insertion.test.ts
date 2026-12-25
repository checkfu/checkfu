// @vitest-environment happy-dom
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { stepPlacements, stepPosition } from "../src/pages/WorkflowInsertion.ts"

const graph: typeof AutomationGraph.Encoded = {
	start: "route",
	nodes: {
		route: {
			type: "if",
			cases: [
				{ when: { all: [{ value: "{{trigger.body.skip}}", op: "equals", to: true }] }, then: null },
			],
			else: "done",
		},
		done: { type: "end", result: "Prepared" },
	},
}

it("places a new step on the only route, and waits for a choice between several", () => {
	const only = stepPlacements(graph, "route", true, "end")
	expect(only.map(({ value }) => value)).toEqual(["route:route:case_1"])
	expect(stepPosition(only, null)?.value).toBe("route:route:case_1")

	const several = stepPlacements(graph, "route", true, "if")
	expect(several.length).toBeGreaterThan(1)
	expect(stepPosition(several, null)).toBeUndefined()
	expect(stepPosition(several, "entry")?.value).toBe("entry")
	expect(stepPosition(several, "")).toBeUndefined()
})

it("says that a run fails where an error is not handled, for a step that reads or saves an Artifact too", () => {
	const reading: typeof AutomationGraph.Encoded = {
		start: "read",
		nodes: {
			read: {
				type: "artifact",
				action: "read",
				artifact_id: "art_report",
				path: "report.md",
				then: { out: "done", error: null, missing: null },
			},
			done: { type: "end" },
		},
	}
	expect(stepPlacements(reading, "read", true, "if").map(({ label }) => label)).toEqual([
		"Before the first step · read",
		"read · On success → done",
		"read · On resource error → Fail run",
		"read · When the path is missing → End workflow",
	])
})
