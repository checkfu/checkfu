import * as Effect from "effect/Effect"
import { expect, it, vi } from "vitest"
import type { AlternateHarnessShape } from "../src/Harness/AlternateHarness.ts"
import { makeTurnExecutor } from "../src/Harness/TurnExecutor.ts"
import type { PiTurnOutcome } from "../src/Pi/PiTurn.ts"

const call = {
	tool_use_id: "tu_1_1",
	awaits: "result" as const,
	name: "lookup",
	mcp_server_name: "",
	input: { id: "42" },
}
const usage = { input_tokens: 8, output_tokens: 3 }
const pause: PiTurnOutcome = { ok: "paused", calls: [call], model_usage: usage }
const answer = { type: "result" as const, text: "Found 42", is_error: false }
const disconnected = () => Effect.die(new Error("Runtime unavailable"))

const runtime = (overrides: Partial<AlternateHarnessShape>): AlternateHarnessShape => ({
	runTurn: disconnected,
	recoverTurn: disconnected,
	abortTurn: disconnected,
	closeUnsubmittedTurn: disconnected,
	pauseUsage: disconnected,
	answerCall: disconnected,
	...overrides,
})

it.each(["pi", "alternate"] as const)(
	"routes recovered pause controls only to %s when the other runtime is unavailable",
	async (scope) => {
		const otherPause = vi.fn(disconnected)
		const otherAnswer = vi.fn(disconnected)
		const otherRecovery = vi.fn(disconnected)
		const debit = vi.fn(() => Effect.succeed(usage))
		const deliver = vi.fn(() => Effect.succeed("delivered" as const))
		const owner = runtime({
			recoverTurn: () => Effect.succeed(pause),
			pauseUsage: debit,
			answerCall: deliver,
		})
		const other = runtime({
			recoverTurn: otherRecovery,
			pauseUsage: otherPause,
			answerCall: otherAnswer,
		})
		const executor =
			scope === "pi" ? makeTurnExecutor(owner, other) : makeTurnExecutor(other, owner)
		const receipt = await Effect.runPromise(executor.recoverTurn("session", "turn:1", null))
		expect(receipt).toMatchObject({ ...pause, runtime: scope })
		if (receipt?.runtime === undefined) {
			throw new Error("Recovered pause has no owner")
		}
		await expect(
			Effect.runPromise(
				executor.pauseUsage("session", "turn:1", call.tool_use_id, receipt.runtime),
			),
		).resolves.toEqual(usage)
		await expect(
			Effect.runPromise(executor.answerCall("session", call.tool_use_id, answer, receipt.runtime)),
		).resolves.toBe("delivered")
		expect(debit).toHaveBeenCalledExactlyOnceWith("session", "turn:1", call.tool_use_id)
		expect(deliver).toHaveBeenCalledExactlyOnceWith("session", call.tool_use_id, answer)
		expect(otherRecovery).toHaveBeenCalledTimes(1)
		expect(otherPause).not.toHaveBeenCalled()
		expect(otherAnswer).not.toHaveBeenCalled()
	},
)
