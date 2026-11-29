import * as Cloudflare from "@alchemy.run/cloudflare"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import { DEFAULT_AGENT_HARNESS, isAgentHarness } from "@checkfu/sdk/AgentInput"
import { addModelUsage } from "@checkfu/sdk/Schemas"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import { HarnessCallFailed, harnessCall } from "../HarnessCall.ts"
import { PiHarnessWorker } from "../Pi/PiHarness.ts"
import type { PiActionAnswer, PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import { AlternateHarnessWorker } from "./AlternateHarness.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"

export interface TurnExecutorService {
	readonly runTurn: (
		conversation: string,
		request: PiTurnRequest,
	) => Effect.Effect<PiTurnOutcome, HarnessCallFailed>
	readonly recoverTurn: (
		conversation: string,
		operationId: string,
		harness: AgentHarness | null,
	) => Effect.Effect<PiTurnOutcome | null, HarnessCallFailed>
	readonly abortTurn: (
		conversation: string,
		operationId: string,
		harness: AgentHarness | null,
	) => Effect.Effect<void, HarnessCallFailed>
	readonly pauseUsage: (
		conversation: string,
		operationId: string,
		pause: string,
		harness: AgentHarness | null,
	) => Effect.Effect<ModelUsage, HarnessCallFailed>
	readonly answerCall: (
		conversation: string,
		toolUseId: string,
		answer: typeof PiActionAnswer.Type,
		harness: AgentHarness | null,
	) => Effect.Effect<"delivered" | "gone", HarnessCallFailed>
}

export class TurnExecutor extends Context.Service<TurnExecutor, TurnExecutorService>()(
	"@checkfu/api/TurnExecutor",
) {}

export const TurnExecutorLive = Layer.effect(
	TurnExecutor,
	Effect.gen(function* () {
		const pi = yield* Cloudflare.Workers.bindWorker(PiHarnessWorker)
		const alternate = yield* Cloudflare.Workers.bindWorker(
			Cloudflare.Worker.ref(AlternateHarnessWorker),
		)
		const owner = (harness: AgentHarness) => (harness === DEFAULT_AGENT_HARNESS ? pi : alternate)
		return {
			runTurn: (conversation, request) => {
				const harness = request.harness ?? DEFAULT_AGENT_HARNESS
				if (!isAgentHarness(harness)) {
					return Effect.succeed(
						failedHarnessTurn(
							"unsupported_harness",
							"The pinned agent revision uses a harness that is no longer available.",
							true,
						),
					)
				}
				return harnessCall(
					Effect.suspend(() => owner(harness).runTurn(conversation, request)),
				).pipe(Effect.withSpan("TurnExecutor.runTurn"))
			},
			recoverTurn: (conversation, operationId, harness) => {
				const recover = (worker: typeof pi | typeof alternate) =>
					harnessCall(Effect.suspend(() => worker.recoverTurn(conversation, operationId)))
				const work =
					harness === null
						? Effect.gen(function* () {
								// A completed turn must remain recoverable during a projection outage.
								const inspections = yield* Effect.all(
									[Effect.result(recover(pi)), Effect.result(recover(alternate))],
									{ concurrency: "unbounded" },
								)
								const receipts = inspections.flatMap((inspection) =>
									Result.isSuccess(inspection) && inspection.success !== null
										? [inspection.success]
										: [],
								)
								// An interruption without the pin fences both runtimes.
								const settled = receipts.filter(
									(receipt) => receipt.ok !== false || receipt.error._tag !== "TurnInterrupted",
								)
								if (settled.length > 1) {
									return yield* new HarnessCallFailed({
										cause: "Two runtimes own the same Session turn.",
									})
								}
								if (settled[0] !== undefined) {
									return settled[0]
								}
								// An interruption-only result may come from the non-owner.
								const failed = inspections.find(Result.isFailure)
								return failed === undefined
									? (receipts[0] ?? null)
									: yield* Effect.fail(failed.failure)
							})
						: recover(owner(harness))
				return work.pipe(Effect.withSpan("TurnExecutor.recoverTurn"))
			},
			abortTurn: (conversation, operationId, harness) => {
				const abort = (worker: typeof pi | typeof alternate) =>
					harnessCall(Effect.suspend(() => worker.abortTurn(conversation, operationId)))
				const work =
					harness === null
						? Effect.gen(function* () {
								const attempts = yield* Effect.all(
									[Effect.result(abort(pi)), Effect.result(abort(alternate))],
									{ concurrency: "unbounded" },
								)
								const failed = attempts.find(Result.isFailure)
								if (failed !== undefined) {
									return yield* Effect.fail(failed.failure)
								}
							})
						: abort(owner(harness)).pipe(Effect.asVoid)
				return work.pipe(Effect.withSpan("TurnExecutor.abortTurn"))
			},
			pauseUsage: (conversation, operationId, pause, harness) => {
				const usage = (worker: typeof pi | typeof alternate) =>
					harnessCall(Effect.suspend(() => worker.pauseUsage(conversation, operationId, pause)))
				const work =
					harness === null
						? Effect.map(
								Effect.all([usage(pi), usage(alternate)], { concurrency: "unbounded" }),
								([a, b]) => addModelUsage(a, b),
							)
						: usage(owner(harness))
				return work.pipe(Effect.withSpan("TurnExecutor.pauseUsage"))
			},
			answerCall: (conversation, toolUseId, answer, harness) => {
				const deliver = (worker: typeof pi | typeof alternate) =>
					harnessCall(Effect.suspend(() => worker.answerCall(conversation, toolUseId, answer)))
				const work =
					harness === null
						? Effect.gen(function* () {
								const attempts = yield* Effect.all(
									[Effect.result(deliver(pi)), Effect.result(deliver(alternate))],
									{ concurrency: "unbounded" },
								)
								if (
									attempts.some(
										(attempt) => Result.isSuccess(attempt) && attempt.success === "delivered",
									)
								) {
									return "delivered" as const
								}
								const failed = attempts.find(Result.isFailure)
								return failed === undefined ? ("gone" as const) : yield* Effect.fail(failed.failure)
							})
						: deliver(owner(harness))
				return work.pipe(Effect.withSpan("TurnExecutor.answerCall"))
			},
		}
	}),
)
