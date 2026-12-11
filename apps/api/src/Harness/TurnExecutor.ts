import * as Workers from "@alchemy.run/cloudflare/Workers"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import { DEFAULT_AGENT_HARNESS, isAgentHarness } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import { HarnessCallFailed, harnessCall } from "../HarnessCall.ts"
import { Metrics, turnOutcomeKind } from "../Metrics.ts"
import type { MetricsService } from "../Metrics.ts"
import { SessionHostWorker } from "./SessionHost.ts"
import type {
	HarnessActionAnswer,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "@checkfu/harnesses/session-protocol"
import { AlternateHarnessWorker } from "./AlternateHarness.ts"
import type { HarnessTurnWorker } from "./AlternateHarness.ts"
import { failedHarnessTurn } from "@checkfu/harnesses/session-protocol"

type TurnRuntime = "pi" | "alternate"

// Allow a second receipt to expose conflicting ownership without making a healthy
// owner wait for a Worker that cannot respond.
const ownershipCheckGrace = "1 second"
export type RecoveredTurn = HarnessTurnOutcome & { readonly runtime?: TurnRuntime }
export type TurnControlRoute = AgentHarness | TurnRuntime

export interface TurnExecutorService {
	readonly runTurn: (
		conversation: string,
		request: HarnessTurnRequest,
	) => Effect.Effect<HarnessTurnOutcome, HarnessCallFailed>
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
	readonly eraseConversation: (conversation: string) => Effect.Effect<void, HarnessCallFailed>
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
		answer: typeof HarnessActionAnswer.Type,
		route: TurnControlRoute,
	) => Effect.Effect<"delivered" | "gone", HarnessCallFailed>
}

export class TurnExecutor extends Context.Service<TurnExecutor, TurnExecutorService>()(
	"@checkfu/api/TurnExecutor",
) {}

export const makeTurnExecutor = (
	pi: HarnessTurnWorker,
	alternate: HarnessTurnWorker,
	metrics: MetricsService,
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
			return Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
				harnessCall(Effect.suspend(() => owner(harness).runTurn(conversation, request))).pipe(
					Effect.onExit((exit) =>
						Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
							? Effect.void
							: Effect.flatMap(Clock.currentTimeMillis, (now) =>
									metrics.turnFinished({
										harness,
										outcome: Exit.isSuccess(exit) ? turnOutcomeKind(exit.value) : "unreachable",
										durationMs: now - startedAt,
									}),
								),
					),
				),
			).pipe(Effect.withSpan("TurnExecutor.runTurn"))
		},
		recoverTurn: (conversation, operationId, route, segment) => {
			const recover = (worker: HarnessTurnWorker) =>
				harnessCall(Effect.suspend(() => worker.recoverTurn(conversation, operationId, segment)))
			const inspect = (runtime: TurnRuntime) =>
				Effect.map(Effect.result(recover(runtimes[runtime])), (result) => ({ runtime, result }))
			const work =
				route === null
					? Effect.scoped(
							Effect.gen(function* () {
								const piInspection = yield* Effect.forkScoped(inspect("pi"))
								const alternateInspection = yield* Effect.forkScoped(inspect("alternate"))
								const first = yield* Effect.raceFirst(
									Fiber.join(piInspection),
									Fiber.join(alternateInspection),
								)
								const remaining = Fiber.join(
									first.runtime === "pi" ? alternateInspection : piInspection,
								)
								const firstReceipt = Result.isSuccess(first.result) ? first.result.success : null
								// An interruption can be written by either Worker, including the non-owner.
								const second =
									firstReceipt !== null &&
									(firstReceipt.ok !== false || firstReceipt.error._tag !== "TurnInterrupted")
										? Option.getOrUndefined(
												yield* Effect.timeoutOption(remaining, ownershipCheckGrace),
											)
										: yield* remaining
								const inspections = second === undefined ? [first] : [first, second]
								const receipts = inspections.flatMap(({ result, runtime }) =>
									Result.isFailure(result) || result.success === null
										? []
										: [{ receipt: result.success, runtime }],
								)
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
									return receipt.ok === "paused" ? { ...receipt, runtime } : receipt
								}
								const failed = inspections.map(({ result }) => result).find(Result.isFailure)
								return failed === undefined ? (receipts[0]?.receipt ?? null) : yield* failed.failure
							}),
						)
					: recover(owner(route))
			return work.pipe(Effect.withSpan("TurnExecutor.recoverTurn"))
		},
		abortTurn: (conversation, operationId, harness) => {
			const abort = (worker: HarnessTurnWorker) =>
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
		eraseConversation: (conversation) =>
			Effect.forEach(
				[pi, alternate],
				(worker) => harnessCall(Effect.suspend(() => worker.eraseConversation(conversation))),
				{ concurrency: "unbounded", discard: true },
			).pipe(Effect.withSpan("TurnExecutor.eraseConversation")),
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
		const pi = yield* Workers.bindWorker(SessionHostWorker)
		const alternate = yield* Workers.bindWorker(Workers.Worker.ref(AlternateHarnessWorker))
		return makeTurnExecutor(pi, alternate, yield* Metrics)
	}),
)
