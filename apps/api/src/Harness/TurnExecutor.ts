import * as Cloudflare from "@alchemy.run/cloudflare"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import { DEFAULT_AGENT_HARNESS, isAgentHarness } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import { HarnessCallFailed, harnessCall } from "../HarnessCall.ts"
import { PiHarnessWorker } from "../Pi/PiHarness.ts"
import type { PiActionAnswer, PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import { AlternateHarnessWorker } from "./AlternateHarness.ts"
import type { AlternateHarnessShape } from "./AlternateHarness.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"

type TurnRuntime = "pi" | "alternate"
export type RecoveredTurn = PiTurnOutcome & { readonly runtime?: TurnRuntime }
export type TurnControlRoute = AgentHarness | TurnRuntime

export interface TurnExecutorService {
	readonly runTurn: (
		conversation: string,
		request: PiTurnRequest,
	) => Effect.Effect<PiTurnOutcome, HarnessCallFailed>
	readonly recoverTurn: (
		conversation: string,
		operationId: string,
		route: TurnControlRoute | null,
		segment?: number,
	) => Effect.Effect<RecoveredTurn | null, HarnessCallFailed>
	readonly abortTurn: (
		conversation: string,
		operationId: string,
		harness: AgentHarness | null,
	) => Effect.Effect<void, HarnessCallFailed>
	readonly pauseUsage: (
		conversation: string,
		operationId: string,
		pause: string,
		route: TurnControlRoute,
		segment?: number,
	) => Effect.Effect<ModelUsage, HarnessCallFailed>
	readonly answerCall: (
		conversation: string,
		toolUseId: string,
		answer: typeof PiActionAnswer.Type,
		route: TurnControlRoute,
	) => Effect.Effect<"delivered" | "gone", HarnessCallFailed>
}

export class TurnExecutor extends Context.Service<TurnExecutor, TurnExecutorService>()(
	"@checkfu/api/TurnExecutor",
) {}

export const makeTurnExecutor = (
	pi: AlternateHarnessShape,
	alternate: AlternateHarnessShape,
): TurnExecutorService => {
	const runtimes = { pi, alternate }
	const owner = (route: TurnControlRoute) => (route === DEFAULT_AGENT_HARNESS ? pi : alternate)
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
			return harnessCall(Effect.suspend(() => owner(harness).runTurn(conversation, request))).pipe(
				Effect.withSpan("TurnExecutor.runTurn"),
			)
		},
		recoverTurn: (conversation, operationId, route, segment) => {
			const recover = (worker: AlternateHarnessShape) =>
				harnessCall(Effect.suspend(() => worker.recoverTurn(conversation, operationId, segment)))
			const inspect = (runtime: TurnRuntime) =>
				Effect.result(Effect.map(recover(runtimes[runtime]), (receipt) => ({ runtime, receipt })))
			const work =
				route === null
					? Effect.gen(function* () {
							// A completed turn must remain recoverable during a projection outage.
							const inspections = yield* Effect.all([inspect("pi"), inspect("alternate")], {
								concurrency: "unbounded",
							})
							const receipts = inspections.flatMap((inspection) => {
								if (Result.isFailure(inspection)) {
									return []
								}
								const { receipt, runtime } = inspection.success
								return receipt === null ? [] : [{ receipt, runtime }]
							})
							// An interruption without the pin fences both runtimes.
							const settled = receipts.filter(
								({ receipt }) => receipt.ok !== false || receipt.error._tag !== "TurnInterrupted",
							)
							if (settled.length > 1) {
								return yield* new HarnessCallFailed({
									cause: "Two runtimes own the same Session turn.",
								})
							}
							if (settled[0] !== undefined) {
								const { receipt, runtime } = settled[0]
								// The pause's controls and continuation must use the same runtime.
								return receipt.ok === "paused" ? { ...receipt, runtime } : receipt
							}
							// An interruption-only result may come from the non-owner.
							const failed = inspections.find(Result.isFailure)
							return failed === undefined ? (receipts[0]?.receipt ?? null) : yield* failed.failure
						})
					: recover(owner(route))
			return work.pipe(Effect.withSpan("TurnExecutor.recoverTurn"))
		},
		abortTurn: (conversation, operationId, harness) => {
			const abort = (worker: AlternateHarnessShape) =>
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
								return yield* failed.failure
							}
						})
					: abort(owner(harness)).pipe(Effect.asVoid)
			return work.pipe(Effect.withSpan("TurnExecutor.abortTurn"))
		},
		pauseUsage: (conversation, operationId, pause, route, segment) =>
			harnessCall(
				Effect.suspend(() => owner(route).pauseUsage(conversation, operationId, pause, segment)),
			).pipe(Effect.withSpan("TurnExecutor.pauseUsage")),
		answerCall: (conversation, toolUseId, answer, route) =>
			harnessCall(
				Effect.suspend(() => owner(route).answerCall(conversation, toolUseId, answer)),
			).pipe(Effect.withSpan("TurnExecutor.answerCall")),
	}
}

export const TurnExecutorLive = Layer.effect(
	TurnExecutor,
	Effect.gen(function* () {
		const pi = yield* Cloudflare.Workers.bindWorker(PiHarnessWorker)
		const alternate = yield* Cloudflare.Workers.bindWorker(
			Cloudflare.Worker.ref(AlternateHarnessWorker),
		)
		return makeTurnExecutor(pi, alternate)
	}),
)
