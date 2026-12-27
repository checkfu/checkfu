import { turnCalls } from "../Protocol/ToolEventBounds.ts"
import type { TurnTimingLog } from "../Harness/TurnTiming.ts"
import { DEFAULT_TURN_IDLE_MS } from "../Harness/TurnTiming.ts"
import type { McpToolOf, TurnCalls } from "../Protocol/ToolEventBounds.ts"
import type { ModelUsage, ToolEvent } from "../Protocol/SessionFields.ts"
import type { CredentialReference } from "../Providers/Credentials.ts"
import { providerFailureStatus } from "../Providers/ProviderFailures.ts"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import { clampThinkingLevel } from "@earendil-works/pi-ai"
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai"
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate"
import { DEFAULT_COMPACTION_POLICY, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import type {
	AgentChange,
	Harness,
	SignalResult,
	SignalToken,
	TaskId,
	UserInput,
} from "@earendil-works/pi-durable"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Latch from "effect/Latch"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import { keptTailTokens } from "./Compaction.ts"
import { PI_HARNESS_SETTINGS } from "./PiContextBudget.ts"
import { deliverAnswer, mayHaveParkedActions, parkedActions } from "./PiActions.ts"
import type { ActionAnswer, ParkedAction } from "./PiActions.ts"
import { mapAssistantMessageToOutcome, mapUnansweredToError } from "./PiRefusals.ts"
import { ActiveUsage, SessionSystemContext, TurnOutputDoc, TurnSteers } from "./PiDocRegistry.ts"
import { isTurnOverMessage } from "./PiModelUsage.ts"
import { filteredTool } from "./PiBrands.ts"
import { REQUEST_CONNECTION_TOOL, disabledBuiltinTools } from "../Protocol/BuiltinTools.ts"
import { canReadAgentTools, decodeAgentTools } from "../Protocol/Connectors.ts"
import {
	beginTurnUsage,
	enterTurnUsageSegment,
	lastReported,
	pauseTurnUsage,
	settleTurnUsage,
} from "./PiTurnUsage.ts"
import { failedHarnessTurn, unavailableModelCredential } from "../Harness/HarnessTurn.ts"
import { REPEATED_CALLS_MESSAGE, toolLimitMessage } from "../Harness/ToolLimit.ts"
import { HarnessAnswerRefused, mcpServerErrorKey } from "../Harness/TurnContract.ts"
import type {
	AgentEffort,
	McpServerError,
	ModelFallback,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "../Harness/TurnContract.ts"
import { hasImages, imageRefusal, userInput } from "./PiImages.ts"
import { contractOf, correctionsSent, outputInstruction } from "./PiOutputSchema.ts"
import { gradeReply } from "./ReplyGrade.ts"
import type { TurnOutput } from "../Protocol/TurnOutput.ts"
import { SUBAGENT_SESSION_TOOLS } from "../Protocol/Subagents.ts"
import {
	submissionOf,
	operationTurn,
	turnSteers,
	readTurnSnapshot,
	readTurnToolEvents,
} from "./PiTurnReading.ts"
import type { TurnSnapshotMode, TurnSnapshot } from "./PiTurnReading.ts"
import {
	endLateSteers,
	RestoredHistoryLimit,
	splitHeadHistory,
	omitTurnEntries,
	omitLateSteers,
	seedPublishedHistory,
	InheritedContextLimit,
	finalizeNewestTurn,
} from "./PiTurnHistory.ts"

/** Host backend contract supplying locking, harness access, workspace entry, and MCP hooks for durable turns. */
export interface PiDurableBackend {
	readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
	readonly hasApiKey: (provider: string) => boolean
	readonly hasModelCredential?: (id: CredentialReference, provider: string) => Promise<boolean>
	readonly model?: (provider: string, modelId: string) => Model<Api> | undefined
	readonly missingCredentialsMessage: (provider: string) => string
	readonly isCancelled: (operationId: string) => boolean
	readonly enterWorkspace: (
		turn: number,
		operationId: string,
		repliesOnly?: boolean,
	) => Promise<boolean>
	readonly enterPreviewSegment?: (operationId: string, segment: number) => void
	readonly pi: () => Promise<Harness>
	readonly ensureRoot: (agent: AgentChange) => Promise<void>
	readonly submit: (input: UserInput, operationId: string) => Promise<void>
	/** Steers the conversation's live run with `input`, or answers `idle` and admits nothing when no run is live. */
	readonly steer: (input: UserInput, operationId: string) => Promise<"steered" | "idle">
	readonly wait: (
		operationId: string,
		signal?: AbortSignal,
	) => Promise<
		{ readonly status: "done" } | { readonly status: "unanswered"; readonly reason?: string }
	>
	readonly abort: (operationId: string) => Effect.Effect<boolean>
	readonly signal: <T>(
		taskId: TaskId,
		token: SignalToken<T>,
		key: string,
		value: T,
	) => Promise<SignalResult>
	readonly reset: Effect.Effect<never>
	readonly turnCalls?: (turn: number) => TurnCalls
	readonly toolLimitReached?: (operationId: string) => boolean
	readonly repeatedCallsReached?: (operationId: string) => boolean
	readonly turnTiming?: TurnTimingLog
	readonly publishMcp?: (request: HarnessTurnRequest) => Promise<boolean>
	readonly discoverMcp?: (request: HarnessTurnRequest, signal: AbortSignal) => Promise<void>
	readonly untilCancelled: <A>(
		operationId: string,
		work: (cancelled: AbortSignal) => Promise<A>,
	) => Promise<A>
	readonly mcpToolOf?: McpToolOf
	readonly mcpErrors?: (turn: number) => ReadonlyArray<McpServerError>
	/** The moves to a backup model the operation made in its current segment. */
	readonly modelFallbacks?: (operationId: string) => ReadonlyArray<ModelFallback>
	/** The saved credential the operation's requests to `provider` use, or null for the deployment's own key. */
	readonly savedCredential?: (operationId: string, provider: string) => string | null | undefined
}

/** A limit of the harness's own that ended the turn: too many tool calls, or one call repeated too often. */
/** The reply of a turn one of its limits ended. */
interface TurnLimit {
	readonly text: string
	readonly stop_reason: { readonly type: "tool_limit" | "refusal" }
}

/** Whether `error` is Pi's refusal of a `whenIdle: "reject"` input sent to a conversation with no live run. */
export const isConversationIdle = (error: unknown): boolean =>
	Predicate.hasProperty(error, "name") && error.name === "ConversationIdle"

const ZERO_MODEL_USAGE: ModelUsage = { input_tokens: 0, output_tokens: 0 }

const PAUSE_POLL_MS = 100

const checkPaused = async (
	pi: Harness,
	operationId: string,
	turn: number,
): Promise<ReadonlyArray<ParkedAction> | undefined> => {
	const record = await submissionOf(pi, operationId)
	if (record?.type === "input" && record.status === "placed") {
		const calls = await parkedActions(pi, turn)
		// Inspecting live tasks can race with settlement and a successor's submission.
		if (calls !== undefined && (await submissionOf(pi, operationId))?.status === "placed") {
			return calls
		}
	}
	return undefined
}

const observePause = (backend: PiDurableBackend, operationId: string, turn: number) =>
	Effect.gen(function* () {
		const pi = yield* Effect.promise(() => backend.pi())
		const signal = yield* Effect.abortSignal
		const wake = Latch.makeUnsafe(false)
		let ended = false
		const end = () => {
			ended = true
			wake.openUnsafe()
		}
		const attach = async () => {
			const observation = await pi.observeTaskGraph(
				{
					advance(call) {
						if (call.kind === "value" && mayHaveParkedActions(call.value)) {
							wake.openUnsafe()
						}
					},
					end,
				},
				withAbortSignal(signal, BACKGROUND_CONTEXT),
			)
			// A backend may finish registration after the race has interrupted this fiber.
			if (signal.aborted) {
				observation.detach()
				return
			}
			signal.addEventListener("abort", () => observation.detach(), { once: true })
			if (mayHaveParkedActions(observation.value)) {
				wake.openUnsafe()
			}
		}
		void attach().catch(end)
		while (true) {
			if (!ended) {
				yield* wake.await
				wake.closeUnsafe()
			}
			const current = ended ? yield* Effect.promise(() => backend.pi()) : pi
			const calls = yield* Effect.promise(() => checkPaused(current, operationId, turn))
			if (calls !== undefined) {
				return { status: "paused" as const, calls }
			}
			if (ended) {
				yield* Effect.sleep(PAUSE_POLL_MS)
			}
		}
	})

/** Snapshots partial turn usage and reported tool/MCP keys when a turn pauses on parked actions. */
export const pausePiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
	pause: string,
	segment: number,
): Effect.Effect<ModelUsage> =>
	backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			return pauseTurnUsage(pi, operationId, segment, async () => {
				const turn = await operationTurn(pi, operationId)
				if (turn === undefined) {
					return
				}
				const matchesPause = async () =>
					(await parkedActions(pi, turn))?.map((call) => call.tool_use_id).join(",") === pause
				if (!(await matchesPause())) {
					return
				}
				const events = await readTurnToolEvents(
					pi,
					operationId,
					turn,
					backend.mcpToolOf,
					backend.turnCalls?.(turn),
				)
				const mcpErrors = backend.mcpErrors?.(turn) ?? []
				if (await matchesPause()) {
					return {
						tools: [...new Set(events.map((event) => event.tool_use_id))],
						mcpErrors: mcpErrors.map(mcpServerErrorKey),
					}
				}
			})
		}),
	)

/** Reads the tool calls of a turn that have ended, leaving out those the segment before already reported. */
export const readPiDurableToolEvents = (
	backend: PiDurableBackend,
	operationId: string,
	segment?: number,
): Effect.Effect<ReadonlyArray<ToolEvent>> =>
	Effect.promise(async () => {
		const pi = await backend.pi()
		const turn = await operationTurn(pi, operationId)
		if (turn === undefined) {
			return []
		}
		const reported = new Set((await lastReported(pi, operationId, segment)).tools)
		const events = await readTurnToolEvents(
			pi,
			operationId,
			turn,
			backend.mcpToolOf,
			backend.turnCalls?.(turn),
			true,
		)
		return events.filter((event) => !reported.has(event.tool_use_id))
	})

const answerImageRefusal = async (
	backend: PiDurableBackend,
	pi: Harness,
	answer: ActionAnswer,
): Promise<HarnessAnswerRefused | undefined> => {
	if (answer.type !== "result" || !hasImages(answer.images)) {
		return undefined
	}
	const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
	const model = (await conversation?.agent(BACKGROUND_CONTEXT))?.model
	const refusal = imageRefusal(
		model === undefined ? undefined : backend.model?.(model.provider, model.modelId),
		model?.provider ?? "unknown",
		model?.modelId ?? "unknown",
		answer,
	)
	return refusal === undefined ? undefined : new HarnessAnswerRefused(refusal)
}

/** Validates image attachments and delivers a confirmation or custom tool answer to a parked call. */
export const answerPiDurableCall = (
	backend: PiDurableBackend,
	tool_use_id: string,
	answer: ActionAnswer,
): Effect.Effect<"delivered" | "gone", HarnessAnswerRefused> =>
	Effect.flatMap(
		Effect.promise(async () => {
			const pi = await backend.pi()
			const refused = await answerImageRefusal(backend, pi, answer)
			return refused === undefined
				? Result.succeed(await deliverAnswer(pi, backend.signal, tool_use_id, answer))
				: Result.fail(refused)
		}),
		Effect.fromResult,
	)

/** Context reference defining how long `abortPiDurableTurn` waits before forcing a backend reset. */
export const AbortGrace = Context.Reference<Duration.Input>("@checkfu/api/AbortGrace", {
	defaultValue: () => "10 seconds",
})

/** Aborts a durable turn operation, falling back to `backend.reset` if the abort grace period elapses. */
export const abortPiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		const grace = yield* AbortGrace
		const watched = yield* Effect.forkDetach(
			Effect.gen(function* () {
				const aborting = yield* Effect.forkDetach(
					Effect.tap(backend.abort(operationId), () =>
						Effect.flatMap(
							Effect.promise(async () => turnSteers(await backend.pi(), operationId)),
							(steers) => Effect.forEach(steers, backend.abort, { discard: true }),
						),
					),
				)
				return yield* Fiber.join(aborting).pipe(
					Effect.timeoutOrElse({ duration: grace, orElse: () => backend.reset }),
				)
			}),
		)
		return yield* Fiber.join(watched)
	})

const admitting = new WeakMap<PiDurableBackend, Map<string, Set<Deferred.Deferred<void>>>>()

const admissionsOf = (backend: PiDurableBackend) => {
	const existing = admitting.get(backend)
	if (existing !== undefined) {
		return existing
	}
	const created = new Map<string, Set<Deferred.Deferred<void>>>()
	admitting.set(backend, created)
	return created
}

/** Clamps an agent effort setting to the thinking level supported by the resolved model. */
export const turnThinkingLevel = (
	effort: AgentEffort | undefined,
	model: Model<Api> | undefined,
): ModelThinkingLevel | null =>
	effort === undefined ? null : model === undefined ? effort : clampThinkingLevel(model, effort)

type PiTurnAdmission = boolean | "missing_key" | "missing_model_credential" | "turn_conflict"

const admitPiTurn = (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.Effect<PiTurnAdmission> =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const done = Deferred.makeUnsafe<void>()
			const admissions = admissionsOf(backend)
			const active = admissions.get(request.operationId) ?? new Set()
			active.add(done)
			admissions.set(request.operationId, active)
			return done
		}),
		() => admitPiTurnUnderWay(backend, request),
		(done) =>
			Effect.andThen(
				Effect.sync(() => {
					const admissions = admissionsOf(backend)
					const active = admissions.get(request.operationId)
					active?.delete(done)
					if (active?.size === 0) {
						admissions.delete(request.operationId)
					}
				}),
				Deferred.succeed(done, undefined),
			),
	)

const toolFilter = (names: ReadonlyArray<string>): NonNullable<AgentChange["tools"]> | null =>
	names.length === 0 ? null : { remove: names.map(filteredTool) }

const admitPiTurnUnderWay = (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.Effect<PiTurnAdmission> => {
	const operationId = request.operationId
	const system = request.systemContext
	const resolvedModel = backend.model?.(request.provider, request.modelId)
	const agentWith = (keepRecentTokens: number | undefined): AgentChange => ({
		tools:
			request.repliesOnly === true
				? []
				: toolFilter([
						...disabledBuiltinTools(
							request.builtins,
							decodeAgentTools(request.tools ?? "[]").flatMap((tool) =>
								tool.type === "custom" ? [tool.name] : [],
							),
						),
						...(request.subagents === undefined ? SUBAGENT_SESSION_TOOLS : []),
						...(request.connectionRequests === true ? [] : [REQUEST_CONNECTION_TOOL]),
					]),
		model: { provider: request.provider, modelId: request.modelId },
		thinkingLevel: turnThinkingLevel(request.effort, resolvedModel),
		instructions: request.system !== null && request.system.length > 0 ? request.system : null,
		compaction: {
			...PI_HARNESS_SETTINGS.compaction,
			reserveTokens: DEFAULT_COMPACTION_POLICY.reserveTokens + estimateTextTokens(system ?? ""),
			...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
		},
	})
	return Effect.gen(function* () {
		const inheritedLimit = yield* InheritedContextLimit
		const restoredLimit = yield* RestoredHistoryLimit
		let finalizedPrevious: string | undefined
		let discovered = false
		while (true) {
			const admitted = yield* backend.withLock(
				Effect.promise(async () => {
					const pi = await backend.pi()
					const submitted = (await submissionOf(pi, operationId)) !== undefined
					if (!submitted) {
						if (backend.isCancelled(operationId)) {
							return false
						}
						const credential = request.modelCredentialId
						if (credential === undefined) {
							if (!backend.hasApiKey(request.provider)) {
								return "missing_key"
							}
						} else {
							const available = await backend.hasModelCredential?.(credential, request.provider)
							if (available !== true || backend.isCancelled(operationId)) {
								const active = await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT)
								if (active?.operation === operationId && active.turn === request.turn) {
									await settleTurnUsage(pi, operationId)
								}
								return backend.isCancelled(operationId) ? false : "missing_model_credential"
							}
						}
					}
					const savedTurn = await operationTurn(pi, operationId)
					if (savedTurn !== undefined && savedTurn !== request.turn) {
						return "turn_conflict" as const
					}
					if (submitted) {
						return true
					}
					const configureRoot = async (lastTurnTokens?: number) => {
						const tail =
							resolvedModel === undefined
								? undefined
								: await keptTailTokens(pi, resolvedModel.contextWindow, lastTurnTokens)
						await backend.ensureRoot(agentWith(tail))
					}
					const hasRoot =
						(await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) !== undefined
					if (!hasRoot) {
						await configureRoot()
					}
					if (backend.isCancelled(operationId)) {
						return false
					}
					let lastTurnTokens: number | undefined
					while (true) {
						const turnState = await beginTurnUsage(
							pi,
							operationId,
							request.turn,
							savedTurn,
							finalizedPrevious,
						)
						if (turnState.status === "stale") {
							return false
						}
						if (turnState.status === "conflict") {
							return "turn_conflict" as const
						}
						if (turnState.status === "waiting") {
							return { waitingFor: turnState.operationId }
						}
						if (turnState.status === "finalize") {
							await finalizeNewestTurn(pi, restoredLimit)
							finalizedPrevious = turnState.operationId
							continue
						}
						lastTurnTokens = turnState.lastTurnTokens
						break
					}
					backend.turnTiming?.start(operationId)
					if (hasRoot) {
						await configureRoot(lastTurnTokens)
					}
					if (backend.isCancelled(operationId)) {
						await settleTurnUsage(pi, operationId)
						return false
					}
					if (
						!(await backend.enterWorkspace(request.turn, request.operationId, request.repliesOnly))
					) {
						await settleTurnUsage(pi, operationId)
						return false
					}
					if ((await backend.publishMcp?.(request)) === true && !discovered) {
						return "discover" as const
					}
					for (const unpublished of request.unpublishedOperationIds) {
						await omitTurnEntries(pi, unpublished, restoredLimit)
					}
					if (request.unpublishedOperationIds.length > 0) {
						await splitHeadHistory(pi, inheritedLimit)
					}
					if (backend.isCancelled(operationId)) {
						return false
					}
					if (system !== undefined) {
						await pi.commit(async (tx) => {
							const stored = await tx.doc(SessionSystemContext)
							if (stored.text !== system) {
								stored.text = system
								stored.updated_at = Date.now()
							}
						}, BACKGROUND_CONTEXT)
					}
					const output = request.output
					if (output !== undefined) {
						await pi.commit(async (tx) => {
							const stored = await tx.doc(TurnOutputDoc)
							stored.operation = operationId
							stored.schema = JSON.stringify(output.schema)
							stored.retries = output.retries
						}, BACKGROUND_CONTEXT)
					}
					await seedPublishedHistory(pi, request)
					if (backend.isCancelled(operationId)) {
						return false
					}
					await backend.submit(
						userInput(
							output === undefined ? request.text : request.text + outputInstruction(output.schema),
							request.images,
						),
						operationId,
					)
					return true
				}),
			)
			if (admitted === "discover") {
				const discover = backend.discoverMcp
				if (discover !== undefined) {
					yield* Effect.promise((interrupted) =>
						backend.untilCancelled(operationId, (cancelled) =>
							discover(request, AbortSignal.any([interrupted, cancelled])),
						),
					)
				}
				discovered = true
				continue
			}
			if (typeof admitted !== "object") {
				return admitted
			}
			yield* abortPiDurableTurn(backend, admitted.waitingFor)
			yield* Effect.promise((signal) => backend.wait(admitted.waitingFor, signal))
		}
	})
}

/** Long-running tools can buffer their output until completion. Their own limits and the hard turn deadline still apply. */
const guardProgress = (backend: PiDurableBackend, operation: string, segment: number) =>
	Effect.gen(function* () {
		const timing = backend.turnTiming
		if (!timing) {
			return
		}
		const limit = yield* TurnIdleTimeoutMs
		while (!backend.isCancelled(operation)) {
			const remaining = timing.remaining(operation, segment, limit)
			if (remaining === undefined) {
				return
			}
			if (remaining > 0) {
				yield* Effect.sleep(Math.min(remaining, limit))
				continue
			}
			const pi = yield* Effect.promise(() => backend.pi())
			const current = yield* Effect.promise(() => submissionOf(pi, operation))
			if (current?.status !== "placed") {
				return
			}
			const inspection = yield* Effect.promise(() => pi.inspect(BACKGROUND_CONTEXT))
			if (inspection.tasks.some(({ record }) => record.kind === "pi.tool")) {
				yield* Effect.sleep(limit)
				continue
			}
			// Inspection can race a delta, a new segment or a user interrupt.
			const left = timing.remaining(operation, segment, limit)
			if (left !== undefined && left <= 0 && !backend.isCancelled(operation)) {
				timing.expire(operation, segment)
				yield* abortPiDurableTurn(backend, operation)
				return
			}
		}
	})

/** Milliseconds of silence allowed between durable turn steps. */
export const TurnIdleTimeoutMs = Context.Reference<number>("@checkfu/pi/TurnIdleTimeoutMs", {
	defaultValue: () => DEFAULT_TURN_IDLE_MS,
})

const observeAdmittedPiTurn = Effect.fn("PiDurableEngine.observeAdmittedTurn")(function* (
	backend: PiDurableBackend,
	operationId: string,
	providerForLog: string,
	segment?: number,
): Effect.fn.Return<HarnessTurnOutcome> {
	const turn = yield* Effect.promise(async () => operationTurn(await backend.pi(), operationId))
	if (turn === undefined) {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "missing_turn_admission",
				message: "The submitted operation has no recorded turn.",
				terminal: true,
			},
		}
	}
	const settled = yield* Effect.scoped(
		Effect.gen(function* () {
			yield* Effect.forkScoped(guardProgress(backend, operationId, segment ?? 1))
			return yield* Effect.raceFirst(
				Effect.promise((signal) => backend.wait(operationId, signal)),
				observePause(backend, operationId, turn),
			)
		}),
	)
	const late =
		settled.status === "paused"
			? []
			: yield* backend.withLock(
					Effect.promise(async () => endLateSteers(await backend.pi(), operationId)),
				)
	if (late.length > 0) {
		const restoredLimit = yield* RestoredHistoryLimit
		yield* Effect.promise(async (signal) => {
			const pi = await backend.pi()
			for (const steer of late) {
				await backend.wait(steer, signal)
			}
			await omitLateSteers(pi, late, restoredLimit)
		})
	}
	return yield* Effect.uninterruptible(
		Effect.gen(function* () {
			const pi = yield* Effect.promise(() => backend.pi())
			const limit: TurnLimit | undefined =
				settled.status === "paused"
					? undefined
					: backend.toolLimitReached?.(operationId) === true
						? {
								text: toolLimitMessage((backend.turnCalls?.(turn) ?? turnCalls()).limit),
								stop_reason: { type: "tool_limit" },
							}
						: backend.repeatedCallsReached?.(operationId) === true
							? { text: REPEATED_CALLS_MESSAGE, stop_reason: { type: "refusal" } }
							: undefined
			const mode: TurnSnapshotMode =
				settled.status === "paused"
					? "paused"
					: limit !== undefined && settled.status === "done"
						? "limited"
						: settled.status === "done"
							? "done"
							: settled.reason === "model_error"
								? "model-error"
								: "unanswered"
			const { snapshot, tool_events, mcp_errors } = yield* Effect.promise(async () => {
				const reported = await lastReported(pi, operationId, segment)
				const reportedTools = new Set(reported.tools)
				const reportedErrors = new Set(reported.mcpErrors)
				const snapshot = await readTurnSnapshot(pi, operationId, turn, {
					mode,
					...(backend.mcpToolOf === undefined ? {} : { mcpToolOf: backend.mcpToolOf }),
					...(backend.turnCalls === undefined ? {} : { calls: backend.turnCalls(turn) }),
				})
				return {
					snapshot,
					tool_events: snapshot.toolEvents.filter((event) => !reportedTools.has(event.tool_use_id)),
					mcp_errors: (backend.mcpErrors?.(turn) ?? []).filter(
						(error) => !reportedErrors.has(mcpServerErrorKey(error)),
					),
				}
			})
			const timing = backend.turnTiming?.report(operationId)
			const model_fallbacks = (backend.modelFallbacks?.(operationId) ?? []).map(
				({ from, to, error_type }) => ({ from, to, error_type }),
			)
			const reports = {
				...(model_fallbacks.length === 0 ? {} : { model_fallbacks }),
				...(tool_events.length === 0 ? {} : { tool_events }),
				...(mcp_errors.length === 0 ? {} : { mcp_errors }),
				...(timing === undefined ? {} : { timing }),
			}
			if (settled.status === "paused") {
				return { ok: "paused" as const, calls: settled.calls, ...reports }
			}
			const outcome = yield* settledOutcome(
				pi,
				operationId,
				settled,
				providerForLog,
				limit,
				snapshot,
				(provider) => backend.savedCredential?.(operationId, provider),
			)
			if (
				!outcome.ok &&
				outcome.error._tag === "TurnInterrupted" &&
				backend.turnTiming?.expired(operationId)
			) {
				return {
					...failedHarnessTurn(
						"turn_idle_timeout",
						"The turn stopped because it made no progress.",
						false,
						outcome.error.model_usage,
					),
					...reports,
				}
			}
			return outcome.ok === true && late.length > 0
				? { ...outcome, ...reports, reply: { ...outcome.reply, late_steers: late } }
				: { ...outcome, ...reports }
		}),
	)
})

const gradeTurnOutput = async (
	pi: Harness,
	operationId: string,
	snapshot: TurnSnapshot,
	text: string,
): Promise<TurnOutput | undefined> => {
	const contract = contractOf(await pi.snapshot(TurnOutputDoc, BACKGROUND_CONTEXT), operationId)
	if (contract === null) {
		return undefined
	}
	const conversation = snapshot.conversation
	const answer = snapshot.record?.status === "done" ? snapshot.record.answer : undefined
	const corrections =
		conversation === undefined
			? 0
			: await correctionsSent(
					(query, limit, cursor, context) => conversation.entries(query, limit, cursor, context),
					BACKGROUND_CONTEXT,
					answer,
				)
	return { ...gradeReply(text, contract.schema), attempts: corrections + 1 }
}

const settledOutcome = (
	pi: Harness,
	operationId: string,
	settled:
		| { readonly status: "done" }
		| { readonly status: "unanswered"; readonly reason?: string },
	providerForLog: string,
	limit: TurnLimit | undefined,
	snapshot: TurnSnapshot,
	savedCredential: (provider: string) => string | null | undefined,
): Effect.Effect<HarnessTurnOutcome> =>
	Effect.gen(function* () {
		const restoredLimit = yield* RestoredHistoryLimit
		const leaveOut = Effect.promise(() =>
			omitTurnEntries(pi, operationId, restoredLimit, {
				record: snapshot.record,
				conversation: snapshot.conversation,
				ids: snapshot.ownEntries,
			}),
		)
		const settleUsage = Effect.promise(() => settleTurnUsage(pi, operationId))
		if (limit !== undefined && settled.status === "done") {
			const usage = yield* settleUsage
			return {
				ok: true,
				reply: {
					thinking: null,
					...limit,
					...usage,
				},
			}
		}
		if (settled.status === "unanswered") {
			yield* leaveOut
			const usage = yield* settleUsage
			const failed = settled.reason === "model_error" ? snapshot.failedAssistant : undefined
			if (
				settled.reason === "aborted" ||
				settled.reason === "interrupted" ||
				settled.reason === "restart_limit" ||
				(failed !== undefined && isTurnOverMessage(failed))
			) {
				return { ok: false, error: { _tag: "TurnInterrupted", model_usage: usage } }
			}
			const record =
				failed === undefined
					? yield* Effect.promise(() => submissionOf(pi, operationId))
					: undefined
			const error = mapUnansweredToError(
				settled.reason,
				failed,
				snapshot.toolEvents.length > 0,
				savedCredential,
				record?.status === "unanswered" && typeof record.detail === "string"
					? record.detail
					: undefined,
			)
			const status = failed === undefined ? undefined : providerFailureStatus(failed)
			yield* Effect.logWarning("pi turn unanswered").pipe(
				Effect.annotateLogs({
					operationId,
					provider: providerForLog,
					reason: settled.reason ?? "unknown",
					...(failed === undefined
						? {}
						: {
								...(status === undefined ? {} : { status }),
								error_type: error.error_type,
								message: error.message,
							}),
				}),
			)
			return {
				ok: false,
				error: { ...error, model_usage: usage },
			}
		}

		const assistantTurn = snapshot.assistantTurn
		if (assistantTurn === null) {
			yield* leaveOut
			const usage = yield* settleUsage
			return {
				ok: false,
				error: {
					_tag: "TurnFailed",
					error_type: "empty_model_reply",
					message: "Pi durable completed without an assistant entry.",
					model_usage: usage,
					terminal: false,
				},
			}
		}
		const { answer: assistantMessage, thinkingMessages } = assistantTurn
		const outcome = mapAssistantMessageToOutcome(
			assistantMessage,
			ZERO_MODEL_USAGE,
			thinkingMessages,
		)
		if (!outcome.ok) {
			yield* leaveOut
		}
		const output = outcome.ok
			? yield* Effect.promise(() => gradeTurnOutput(pi, operationId, snapshot, outcome.reply.text))
			: undefined
		const usage = yield* settleUsage
		return outcome.ok
			? {
					...outcome,
					reply: {
						...outcome.reply,
						...usage,
						response_started_at: assistantMessage.timestamp,
						...(output === undefined ? {} : { output }),
					},
				}
			: { ...outcome, error: { ...outcome.error, model_usage: usage } }
	})

/**
 * Steers the running turn `operationId` with a message: Pi places it before the run's next model call. One that comes
 * after the run's last model call is ended with the turn and listed in its reply's `late_steers`. Answers `idle`,
 * admitting nothing, when the turn is not running in Pi. Either way the caller queues the message for the next turn.
 */
export const steerPiDurableTurn = (
	backend: PiDurableBackend,
	operationId: string,
	steerOperationId: string,
	text: string,
): Effect.Effect<"steered" | "idle"> =>
	backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			if ((await submissionOf(pi, steerOperationId)) !== undefined) {
				return "steered" as const
			}
			const record = await submissionOf(pi, operationId)
			const running =
				record?.type === "input" && (record.status === "queued" || record.status === "placed")
			if (!running || backend.isCancelled(operationId)) {
				return "idle" as const
			}
			// Recorded before it is submitted, so the turn never misses a steer its run did not take in.
			await pi.commit(async (tx) => {
				const steers = await tx.doc(TurnSteers, operationId, null)
				if (!steers.steers.includes(steerOperationId)) {
					steers.steers.push(steerOperationId)
				}
			}, BACKGROUND_CONTEXT)
			return backend.steer(text, steerOperationId)
		}),
	)

/** Reattaches to an admitted, paused, or cancelled turn operation after restart or reconnect. */
export const recoverPiDurableTurn = Effect.fn("PiDurableEngine.recoverTurn")(function* (
	backend: PiDurableBackend,
	operationId: string,
	segment?: number,
): Effect.fn.Return<HarnessTurnOutcome | null> {
	let underWay = admissionsOf(backend).get(operationId)
	while (underWay !== undefined && underWay.size > 0) {
		yield* Effect.forEach([...underWay], Deferred.await, { discard: true })
		underWay = admissionsOf(backend).get(operationId)
	}
	const probe = yield* backend.withLock(
		Effect.promise(async () => {
			const pi = await backend.pi()
			if (segment !== undefined) {
				const usage = await enterTurnUsageSegment(pi, operationId, segment)
				if (usage !== undefined) {
					return usage
				}
			}
			if ((await submissionOf(pi, operationId)) !== undefined) {
				if (segment !== undefined && !backend.isCancelled(operationId)) {
					backend.turnTiming?.resume(operationId, segment)
					backend.enterPreviewSegment?.(operationId, segment)
				}
				return "submitted" as const
			}
			return backend.isCancelled(operationId) ? ("cancelled" as const) : ("absent" as const)
		}),
	)
	if (typeof probe === "object") {
		return { ok: "paused", calls: [], pause_usage: probe }
	}
	if (probe === "absent") {
		return null
	}
	if (probe === "cancelled") {
		return { ok: false, error: { _tag: "TurnInterrupted" } }
	}
	return yield* observeAdmittedPiTurn(backend, operationId, "unknown", segment)
})

/** Validates, admits, submits, and observes a Pi durable turn through pause or settlement. */
export const runPiDurableTurn = Effect.fn("PiDurableEngine.runTurn")(function* (
	backend: PiDurableBackend,
	request: HarnessTurnRequest,
): Effect.fn.Return<HarnessTurnOutcome> {
	const operationId = request.operationId
	if (hasImages(request.images)) {
		const refusal = imageRefusal(
			backend.model?.(request.provider, request.modelId),
			request.provider,
			request.modelId,
			userInput(request.text, request.images),
		)
		if (refusal !== undefined) {
			return failedHarnessTurn(refusal.error_type, refusal.message, true)
		}
	}
	if (request.tools !== undefined && !canReadAgentTools(request.tools)) {
		return failedHarnessTurn(
			"agent_tools_unreadable",
			"This release cannot read the agent's tools, so the turn did not start without them.",
		)
	}
	const admitted = yield* admitPiTurn(backend, request)
	if (admitted === "missing_model_credential") {
		return unavailableModelCredential(request.modelCredentialId)
	}
	if (admitted === "missing_key") {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "missing_api_key_error",
				message: backend.missingCredentialsMessage(request.provider),
				terminal: false,
			},
		}
	}
	if (!admitted) {
		return { ok: false, error: { _tag: "TurnInterrupted" } }
	}
	if (admitted === "turn_conflict") {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "turn_operation_conflict",
				message: "Each turn has one operation. Retry using the original turn and operation ID.",
				terminal: true,
			},
		}
	}

	return yield* observeAdmittedPiTurn(backend, operationId, request.provider)
})
