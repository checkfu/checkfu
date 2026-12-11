import * as Effect from "effect/Effect"
import { expect, it } from "@effect/vitest"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import { vi } from "vitest"
import type { HarnessTurnWorker } from "../src/Harness/AlternateHarness.ts"
import { makeTurnExecutor } from "../src/Harness/TurnExecutor.ts"
import { makeMetrics } from "../src/Metrics.ts"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import type { HarnessTurnOutcome } from "@checkfu/harnesses/session-protocol"

const call = {
	tool_use_id: "tu_1_1",
	awaits: "result" as const,
	name: "lookup",
	mcp_server_name: "",
	input: { id: "42" },
}
const usage = { input_tokens: 8, output_tokens: 3 }
const pause: HarnessTurnOutcome = { ok: "paused", calls: [call] }
const answer = { type: "result" as const, text: "Found 42", is_error: false }
const disconnected = () => Effect.die(new Error("Runtime unavailable"))
const noMetrics = makeMetrics(() => Effect.void)

const runtime = (overrides: Partial<HarnessTurnWorker>): HarnessTurnWorker => ({
	runTurn: disconnected,
	recoverTurn: disconnected,
	abortTurn: disconnected,
	closeUnsubmittedTurn: disconnected,
	pauseUsage: disconnected,
	answerCall: disconnected,
	eraseConversation: disconnected,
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
		const recover = vi.fn(() => Effect.succeed(pause))
		const owner = runtime({
			recoverTurn: recover,
			pauseUsage: debit,
			answerCall: deliver,
		})
		const other = runtime({
			recoverTurn: otherRecovery,
			pauseUsage: otherPause,
			answerCall: otherAnswer,
		})
		const executor =
			scope === "pi"
				? makeTurnExecutor(owner, other, noMetrics)
				: makeTurnExecutor(other, owner, noMetrics)
		const receipt = await Effect.runPromise(executor.recoverTurn("session", "turn:1", null, 3))
		expect(receipt).toMatchObject({ ...pause, runtime: scope })
		if (receipt?.runtime === undefined) {
			throw new Error("Recovered pause has no owner")
		}
		await expect(
			Effect.runPromise(
				executor.pauseUsage("session", "turn:1", call.tool_use_id, receipt.runtime, 3),
			),
		).resolves.toEqual(usage)
		await expect(
			Effect.runPromise(executor.answerCall("session", call.tool_use_id, answer, receipt.runtime)),
		).resolves.toBe("delivered")
		expect(recover).toHaveBeenCalledExactlyOnceWith("session", "turn:1", 3)
		expect(debit).toHaveBeenCalledExactlyOnceWith("session", "turn:1", call.tool_use_id, 3)
		expect(deliver).toHaveBeenCalledExactlyOnceWith("session", call.tool_use_id, answer)
		expect(otherRecovery).toHaveBeenCalledTimes(1)
		expect(otherPause).not.toHaveBeenCalled()
		expect(otherAnswer).not.toHaveBeenCalled()
	},
)

it.effect("recovers a positive receipt with a held non-owner probe", () =>
	Effect.gen(function* () {
		let released = false
		const held = runtime({
			recoverTurn: () =>
				Effect.onInterrupt(Effect.never, () =>
					Effect.sync(() => {
						released = true
					}),
				),
		})
		const live = runtime({ recoverTurn: () => Effect.succeed(pause) })
		const executor = makeTurnExecutor(held, live, noMetrics)
		const advancing = yield* Effect.forkChild(TestClock.adjust("1 second"))
		expect(yield* executor.recoverTurn("session", "turn:1", null)).toMatchObject({
			...pause,
			runtime: "alternate",
		})
		expect(released).toBe(true)
		yield* Fiber.join(advancing)
	}),
)

it.effect("waits for the owner when the first probe has only an interrupt fence", () =>
	Effect.gen(function* () {
		const interrupted: HarnessTurnOutcome = { ok: false, error: { _tag: "TurnInterrupted" } }
		const fenced = runtime({ recoverTurn: () => Effect.succeed(interrupted) })
		const live = runtime({ recoverTurn: () => Effect.delay(Effect.succeed(pause), "3 seconds") })
		const executor = makeTurnExecutor(fenced, live, noMetrics)
		const recovery = yield* Effect.forkChild(executor.recoverTurn("session", "turn:1", null))
		yield* TestClock.adjust("3 seconds")
		expect(yield* Fiber.join(recovery)).toMatchObject({ ...pause, runtime: "alternate" })
	}),
)

it.effect("refuses dual ownership when both Workers return a receipt", () =>
	Effect.gen(function* () {
		const owner = runtime({ recoverTurn: () => Effect.succeed(pause) })
		const executor = makeTurnExecutor(owner, owner, noMetrics)
		const error = yield* Effect.flip(executor.recoverTurn("session", "turn:1", null))
		expect(error.cause).toBe("Two runtimes own the same Session turn.")
	}),
)

it("erases a conversation on both runtimes and fails when either cannot be reached", async () => {
	const piErase = vi.fn(() => Effect.void)
	const alternateErase = vi.fn(() => Effect.void)
	const executor = makeTurnExecutor(
		runtime({ eraseConversation: piErase }),
		runtime({ eraseConversation: alternateErase }),
		noMetrics,
	)
	await Effect.runPromise(executor.eraseConversation("session"))
	expect(piErase).toHaveBeenCalledExactlyOnceWith("session")
	expect(alternateErase).toHaveBeenCalledExactlyOnceWith("session")

	const halfReachable = makeTurnExecutor(
		runtime({ eraseConversation: () => Effect.void }),
		runtime({}),
		noMetrics,
	)
	const failed = await Effect.runPromise(Effect.flip(halfReachable.eraseConversation("session")))
	expect(failed._tag).toBe("HarnessCallFailed")
})

it.effect("records each finished turn with its harness, outcome and duration", () =>
	Effect.gen(function* () {
		const points: Array<DataPoint> = []
		const metrics = makeMetrics((point) => Effect.sync(() => void points.push(point)))
		const executor = makeTurnExecutor(
			runtime({ runTurn: () => Effect.delay(Effect.succeed(pause), "2 seconds") }),
			runtime({}),
			metrics,
		)
		const request = { harness: "pi" } as Parameters<typeof executor.runTurn>[1]
		const turn = yield* Effect.forkChild(executor.runTurn("session", request))
		yield* TestClock.adjust("2 seconds")
		expect(yield* Fiber.join(turn)).toEqual(pause)
		const unreachable = yield* Effect.flip(
			executor.runTurn("session", { ...request, harness: "codex" }),
		)
		expect(unreachable._tag).toBe("HarnessCallFailed")
		expect(points).toEqual([
			{ indexes: ["turn_finished"], blobs: ["turn_finished", "pi", "paused"], doubles: [2000] },
			{
				indexes: ["turn_finished"],
				blobs: ["turn_finished", "codex", "unreachable"],
				doubles: [0],
			},
		])
	}),
)
