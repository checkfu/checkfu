import { describe, expect, it } from "vitest"
import { saveCloneBaseline } from "../src/Workspace/SessionWorkspace.do.ts"

const run = async (input: {
	readonly turn: number
	readonly firstTurn?: number
	readonly repositories: number
	readonly recorded?: boolean
	readonly checkpoint?: () => Promise<void>
}) => {
	const calls: Array<string> = []
	await saveCloneBaseline({
		turn: input.turn,
		firstTurn: input.firstTurn ?? 1,
		repositories: input.repositories,
		recorded: input.recorded ?? false,
		checkpoint:
			input.checkpoint ??
			(() => {
				calls.push("checkpoint")
				return Promise.resolve()
			}),
		record: (turn) => {
			calls.push(`record ${turn}`)
			return Promise.resolve()
		},
	})
	return calls
}

describe("saveCloneBaseline", () => {
	it("saves the clone and records it before turn 1, so run 1's diff holds only the agent's changes", async () => {
		expect(await run({ turn: 1, repositories: 1 })).toEqual(["checkpoint", "record 0"])
	})

	it("records the clone before the first turn that runs when the turns before it were skipped", async () => {
		expect(await run({ turn: 3, firstTurn: 3, repositories: 1 })).toEqual([
			"checkpoint",
			"record 2",
		])
	})

	it("saves nothing for a session without a repository", async () => {
		expect(await run({ turn: 1, repositories: 0 })).toEqual([])
	})

	it("saves nothing once a save was recorded, as when the turn is prepared again", async () => {
		expect(await run({ turn: 1, repositories: 1, recorded: true })).toEqual([])
	})

	it("saves nothing at a later turn, whose earlier turns already have their own saves", async () => {
		expect(await run({ turn: 2, repositories: 1 })).toEqual([])
	})

	it("does not record a save that failed", async () => {
		const calls: Array<string> = []
		await expect(
			saveCloneBaseline({
				turn: 1,
				firstTurn: 1,
				repositories: 1,
				recorded: false,
				checkpoint: () => Promise.reject(new Error("save failed")),
				record: (turn) => {
					calls.push(`record ${turn}`)
					return Promise.resolve()
				},
			}),
		).rejects.toThrow("save failed")
		expect(calls).toEqual([])
	})
})
