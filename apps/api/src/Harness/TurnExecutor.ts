import * as Workers from "@alchemy.run/cloudflare/Workers"
import type { ModelUsage } from "@checkfu/domain/Session"
import { DEFAULT_AGENT_HARNESS, isAgentHarness } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import { harnessCall } from "../HarnessCall.ts"
import type { HarnessCallFailed } from "../HarnessCall.ts"
import { Metrics, turnOutcomeKind } from "../Metrics.ts"
import type { MetricsService } from "../Metrics.ts"
import { readTurnTelemetryReporter, traceRpcEffect } from "../Sqlite/TurnTelemetry.ts"
import { SessionHostWorker } from "./SessionHost.ts"
import { failedHarnessTurn } from "@checkfu/pi/session-protocol"
import type {
	ContextChange,
	ContextChangeResult,
	ConversationCut,
	HarnessActionAnswer,
	HarnessTurnOutcome,
	HarnessTurnRequest,
	ToolEvent,
} from "@checkfu/pi/session-protocol"

export interface HarnessTurnWorker {
	readonly runTurn: (
		conversation: string,
		request: HarnessTurnRequest,
	) => Effect.Effect<HarnessTurnOutcome>
	readonly recoverTurn: (
		conversation: string,
		operationId: string,
		segment?: number,
	) => Effect.Effect<HarnessTurnOutcome | null>
	readonly abortTurn: (conversation: string, operationId: string) => Effect.Effect<void>
	readonly steerTurn: (
		conversation: string,
		operationId: string,
		steerOperationId: string,
		text: string,
	) => Effect.Effect<"steered" | "idle">
	readonly eraseConversation: (conversation: string) => Effect.Effect<void>
	readonly changeContext: (
		conversation: string,
		change: ContextChange,
	) => Effect.Effect<ContextChangeResult>
	readonly forkConversation: (
		source: string,
		target: string,
		cut: ConversationCut,
	) => Effect.Effect<boolean>
	readonly pauseUsage: (
		conversation: string,
		operationId: string,
		pause: string,
		segment?: number,
	) => Effect.Effect<ModelUsage>
	readonly toolEvents: (
		conversation: string,
		operationId: string,
		segment?: number,
	) => Effect.Effect<ReadonlyArray<ToolEvent>>
	readonly answerCall: (
		conversation: string,
		toolUseId: string,
		answer: typeof HarnessActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone">
}

export type RecoveredTurn = HarnessTurnOutcome & { readonly runtime?: "pi" }
export type TurnControlRoute = AgentHarness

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
	/** Steers the running turn with a message; `idle` when the turn is not running, so nothing was admitted. */
	readonly steerTurn: (
		conversation: string,
		operationId: string,
		steerOperationId: string,
		text: string,
	) => Effect.Effect<"steered" | "idle", HarnessCallFailed>
	readonly eraseConversation: (conversation: string) => Effect.Effect<void, HarnessCallFailed>
	/** Summarizes `conversation`'s older context, waiting until the summary is placed, or starts it over. */
	readonly changeContext: (
		conversation: string,
		change: ContextChange,
	) => Effect.Effect<ContextChangeResult, HarnessCallFailed>
	/**
	 * Starts `target` from the context `source` had at `cut`. `false` when `source` cannot tell that context, which
	 * leaves `target` untouched.
	 */
	readonly forkConversation: (
		source: string,
		target: string,
		cut: ConversationCut,
	) => Effect.Effect<boolean, HarnessCallFailed>
	readonly pauseUsage: (
		conversation: string,
		operationId: string,
		pause: string,
		route: TurnControlRoute,
		segment?: number,
	) => Effect.Effect<ModelUsage, HarnessCallFailed>
	/** The tool calls of a running turn that have ended so far; those of a segment before `segment` are left out. */
	readonly toolEvents: (
		conversation: string,
		operationId: string,
		segment?: number,
	) => Effect.Effect<ReadonlyArray<ToolEvent>, HarnessCallFailed>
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

/**
 * Runs a turn and writes its metrics: how long it took, and, when the harness reports them, how long until its first
 * token and its first tool call. An interrupted call writes nothing.
 */
export const measuredTurn = <E, R>(
	metrics: MetricsService,
	harness: AgentHarness,
	turn: Effect.Effect<HarnessTurnOutcome, E, R>,
): Effect.Effect<HarnessTurnOutcome, E, R> =>
	Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
		turn.pipe(
			Effect.onExit((exit) =>
				Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
					? Effect.void
					: Effect.flatMap(Clock.currentTimeMillis, (now) => {
							const outcome = Exit.isSuccess(exit) ? turnOutcomeKind(exit.value) : "unreachable"
							const timing = Exit.isSuccess(exit) ? exit.value.timing : undefined
							return Effect.all(
								[
									metrics.turnFinished({ harness, outcome, durationMs: now - startedAt }),
									timing?.first_token_ms === undefined
										? Effect.void
										: metrics.turnFirstToken({ harness, outcome, ms: timing.first_token_ms }),
									timing?.first_tool_ms === undefined
										? Effect.void
										: metrics.turnFirstTool({ harness, outcome, ms: timing.first_tool_ms }),
								],
								{ discard: true },
							)
						}),
			),
		),
	)

export const makeTurnExecutor = (
	pi: HarnessTurnWorker,
	metrics: MetricsService,
): TurnExecutorService => ({
	runTurn: (conversation, request) => {
		const harness = request.harness ?? DEFAULT_AGENT_HARNESS
		if (!isAgentHarness(harness)) {
			return Effect.succeed(
				failedHarnessTurn("unsupported_harness", "Only the Pi runtime is supported.", true),
			)
		}
		return measuredTurn(
			metrics,
			harness,
			harnessCall(Effect.suspend(() => pi.runTurn(conversation, request))),
		).pipe(Effect.withSpan("TurnExecutor.runTurn"))
	},
	recoverTurn: (conversation, operationId, _route, segment) =>
		harnessCall(Effect.suspend(() => pi.recoverTurn(conversation, operationId, segment))).pipe(
			Effect.map((receipt) =>
				receipt !== null && receipt.ok === "paused"
					? { ...receipt, runtime: "pi" as const }
					: receipt,
			),
			Effect.withSpan("TurnExecutor.recoverTurn"),
		),
	abortTurn: (conversation, operationId) =>
		harnessCall(Effect.suspend(() => pi.abortTurn(conversation, operationId))).pipe(
			Effect.asVoid,
			Effect.withSpan("TurnExecutor.abortTurn"),
		),
	steerTurn: (conversation, operationId, steerOperationId, text) =>
		harnessCall(
			Effect.suspend(() => pi.steerTurn(conversation, operationId, steerOperationId, text)),
		).pipe(Effect.withSpan("TurnExecutor.steerTurn")),
	eraseConversation: (conversation) =>
		harnessCall(Effect.suspend(() => pi.eraseConversation(conversation))).pipe(
			Effect.withSpan("TurnExecutor.eraseConversation"),
		),
	changeContext: (conversation, change) =>
		harnessCall(Effect.suspend(() => pi.changeContext(conversation, change))).pipe(
			Effect.withSpan("TurnExecutor.changeContext"),
		),
	forkConversation: (source, target, cut) =>
		harnessCall(Effect.suspend(() => pi.forkConversation(source, target, cut))).pipe(
			Effect.withSpan("TurnExecutor.forkConversation"),
		),
	pauseUsage: (conversation, operationId, pause, _route, segment) =>
		harnessCall(
			Effect.suspend(() => pi.pauseUsage(conversation, operationId, pause, segment)),
		).pipe(Effect.withSpan("TurnExecutor.pauseUsage")),
	toolEvents: (conversation, operationId, segment) =>
		harnessCall(Effect.suspend(() => pi.toolEvents(conversation, operationId, segment))).pipe(
			Effect.withSpan("TurnExecutor.toolEvents"),
		),
	answerCall: (conversation, toolUseId, answer) =>
		harnessCall(Effect.suspend(() => pi.answerCall(conversation, toolUseId, answer))).pipe(
			Effect.withSpan("TurnExecutor.answerCall"),
		),
})

export const TurnExecutorLive = Layer.effect(
	TurnExecutor,
	Effect.gen(function* () {
		const telemetry = yield* readTurnTelemetryReporter
		const raw = yield* Workers.bindWorker(SessionHostWorker)
		const pi: HarnessTurnWorker =
			telemetry === undefined
				? raw
				: {
						runTurn: (conversation, request) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"runTurn",
								raw.runTurn(conversation, request),
							),
						recoverTurn: (conversation, operationId, segment) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"recoverTurn",
								raw.recoverTurn(conversation, operationId, segment),
							),
						abortTurn: (conversation, operationId) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"abortTurn",
								raw.abortTurn(conversation, operationId),
							),
						steerTurn: (conversation, operationId, steerOperationId, text) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"steerTurn",
								raw.steerTurn(conversation, operationId, steerOperationId, text),
							),
						eraseConversation: (conversation) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"eraseConversation",
								raw.eraseConversation(conversation),
							),
						changeContext: (conversation, change) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"changeContext",
								raw.changeContext(conversation, change),
							),
						forkConversation: (source, target, cut) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"forkConversation",
								raw.forkConversation(source, target, cut),
							),
						pauseUsage: (conversation, operationId, pause, segment) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"pauseUsage",
								raw.pauseUsage(conversation, operationId, pause, segment),
							),
						toolEvents: (conversation, operationId, segment) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"toolEvents",
								raw.toolEvents(conversation, operationId, segment),
							),
						answerCall: (conversation, toolUseId, answer) =>
							traceRpcEffect(
								telemetry,
								"ApiWorker",
								"SessionHostWorker",
								"answerCall",
								raw.answerCall(conversation, toolUseId, answer),
							),
					}
		return makeTurnExecutor(pi, yield* Metrics)
	}),
)
