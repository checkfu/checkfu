import * as Effect from "effect/Effect"
import { expect, it } from "@effect/vitest"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import { vi } from "vitest"
import { makeTurnExecutor } from "../src/Harness/TurnExecutor.ts"
import type { HarnessTurnWorker } from "../src/Harness/TurnExecutor.ts"
import { makeMetrics } from "../src/Metrics.ts"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import type { HarnessTurnOutcome } from "@checkfu/pi/session-protocol"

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
	steerTurn: disconnected,
	pauseUsage: disconnected,
	answerCall: disconnected,
	eraseConversation: disconnected,
	forkConversation: disconnected,
	changeContext: disconnected,
	toolEvents: disconnected,
	...overrides,
})

it("routes recovered pause controls to the Pi worker and tags paused recovery with runtime pi", async () => {
	const debit = vi.fn(() => Effect.succeed(usage))
	const deliver = vi.fn(() => Effect.succeed("delivered" as const))
	const recover = vi.fn(() => Effect.succeed(pause))
	const executor = makeTurnExecutor(
		runtime({
			recoverTurn: recover,
			pauseUsage: debit,
			answerCall: deliver,
		}),
		noMetrics,
	)
	const receipt = await Effect.runPromise(executor.recoverTurn("session", "turn:1", null, 3))
	expect(receipt).toMatchObject({ ...pause, runtime: "pi" })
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
})

it.effect("returns null or non-paused recovery outcomes without adding a runtime tag", () =>
	Effect.gen(function* () {
		const missing = makeTurnExecutor(
			runtime({ recoverTurn: () => Effect.succeed(null) }),
			noMetrics,
		)
		expect(yield* missing.recoverTurn("session", "turn:1", null)).toBeNull()

		const interrupted: HarnessTurnOutcome = { ok: false, error: { _tag: "TurnInterrupted" } }
		const fenced = makeTurnExecutor(
			runtime({ recoverTurn: () => Effect.succeed(interrupted) }),
			noMetrics,
		)
		expect(yield* fenced.recoverTurn("session", "turn:1", "pi")).toEqual(interrupted)
	}),
)

it("erases a conversation on the Pi worker and fails when unreachable", async () => {
	const piErase = vi.fn(() => Effect.void)
	const executor = makeTurnExecutor(runtime({ eraseConversation: piErase }), noMetrics)
	await Effect.runPromise(executor.eraseConversation("session"))
	expect(piErase).toHaveBeenCalledExactlyOnceWith("session")

	const unreachable = makeTurnExecutor(runtime({}), noMetrics)
	const failed = await Effect.runPromise(Effect.flip(unreachable.eraseConversation("session")))
	expect(failed._tag).toBe("HarnessCallFailed")
})

it.effect(
	"records each finished Pi turn with its harness, outcome and duration and rejects unsupported harnesses",
	() =>
		Effect.gen(function* () {
			const points: Array<DataPoint> = []
			const metrics = makeMetrics((point) => Effect.sync(() => void points.push(point)))
			const runTurn = vi
				.fn<HarnessTurnWorker["runTurn"]>()
				.mockImplementationOnce(() => Effect.delay(Effect.succeed(pause), "2 seconds"))
				.mockImplementationOnce(() => Effect.die(new Error("Runtime unavailable")))
			const executor = makeTurnExecutor(runtime({ runTurn }), metrics)
			const request = { harness: "pi" } as Parameters<typeof executor.runTurn>[1]
			const turn = yield* Effect.forkChild(executor.runTurn("session", request))
			yield* TestClock.adjust("2 seconds")
			expect(yield* Fiber.join(turn)).toEqual(pause)

			const unreachable = yield* Effect.flip(executor.runTurn("session", request))
			expect(unreachable._tag).toBe("HarnessCallFailed")

			const unsupported = yield* executor.runTurn("session", {
				...request,
				harness: "unsupported",
			})
			expect(unsupported).toMatchObject({
				ok: false,
				error: {
					_tag: "TurnFailed",
					error_type: "unsupported_harness",
					terminal: true,
				},
			})
			expect(runTurn).toHaveBeenCalledTimes(2)
			expect(points).toEqual([
				{ indexes: ["turn_finished"], blobs: ["turn_finished", "pi", "paused"], doubles: [2000] },
				{
					indexes: ["turn_finished"],
					blobs: ["turn_finished", "pi", "unreachable"],
					doubles: [0],
				},
			])
		}),
)
