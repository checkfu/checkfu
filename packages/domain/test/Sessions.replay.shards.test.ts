import { describe, expect, it } from "@effect/vitest"
import { merge, shardOf, standingOf, undoneOf } from "./Sessions.replay.shards.ts"
import type { Summary } from "./Sessions.replay.shards.ts"

const part = (
	index: number,
	count: number,
	ran: number,
	found: {
		readonly proved?: boolean
		readonly states?: number
		readonly reached?: boolean
		readonly followed?: ReadonlyArray<string>
	} = {},
): Summary => ({
	shard: { index, count, moves: 10, ran },
	explored: {
		model: "Sessions",
		depth: 2,
		walks: { count: 0 },
		sequences: 1,
		states: 1,
		truncated: false,
		complete: 2,
		unsettled: 0,
		unread: [],
		disagreements: [],
		undecided: [],
		dead: [],
		skipped: [],
		aside: [],
		invariants: [
			{
				aggregate: "Session",
				name: "Held",
				kind: "invariant",
				proved: found.proved ?? true,
				broken: false,
				states: 0,
			},
		],
		rules: [{ name: "Matches", proved: false, broken: false, states: found.states ?? 0 }],
		eventually: [],
		sometimes: [{ name: "Reaches", reached: found.reached ?? false, states: 0 }],
		followed: found.followed ?? [],
		idle: ["StartTurn", "SaveSessionOutputs"].filter((name) => !found.followed?.includes(name)),
		sagas: [],
		unstarted: [],
		compared: 1,
	},
	failures: [],
	unrun: 0,
	replayedRules: [],
	replayedOutcomes: [],
})

describe("the parts of the Session replay", () => {
	it("reads the part a run takes", () => {
		expect(shardOf(undefined)).toBeUndefined()
		expect(shardOf("")).toBeUndefined()
		expect(shardOf("3/8")).toEqual({ index: 3, count: 8 })
		for (const text of ["8/8", "-1/8", "1/0", "1", "1/2/3", "a/8"]) {
			expect(() => shardOf(text)).toThrow()
		}
	})

	it("merges only every part, each once, that ran each deepest move once between them", () => {
		expect(() => merge([part(0, 2, 5), part(1, 2, 5)])).not.toThrow()
		expect(() => merge([part(0, 2, 5)])).toThrow()
		expect(() => merge([part(0, 2, 5), part(0, 2, 5)])).toThrow()
		expect(() => merge([part(0, 2, 5), part(1, 2, 4)])).toThrow()
		expect(() => merge([part(0, 2, 5), part(1, 3, 5)])).toThrow()
	})

	it("counts a rule seen or reached in any part, and proved only where every part proved it", () => {
		const merged = merge([
			part(0, 2, 5, { states: 3, followed: ["StartTurn"] }),
			part(1, 2, 5, { proved: false, reached: true, followed: ["SaveSessionOutputs"] }),
		])
		expect(standingOf(merged)).toEqual({
			"Session.Held": "unseen",
			"Sessions.Matches": "checked",
			"Sessions.Reaches": "reached",
		})
		expect(merged.explored.idle).toEqual([])
		expect(merged.explored.followed.toSorted()).toEqual(["SaveSessionOutputs", "StartTurn"])
		expect(undoneOf(merged)).toEqual([
			"Session.Held was not looked at in any state: no sequence changed its aggregate",
		])
	})
})
