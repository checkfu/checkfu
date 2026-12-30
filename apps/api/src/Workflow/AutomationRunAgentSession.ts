import type { RuntimeContext } from "alchemy/RuntimeContext"
import {
	AGENT_UNAVAILABLE,
	AGENT_UNAVAILABLE_MESSAGE,
	ENVIRONMENT_UNAVAILABLE,
	ENVIRONMENT_UNAVAILABLE_MESSAGE,
	NO_SESSION_INPUTS,
	RESOURCE_UNAVAILABLE,
	SessionInputs,
	decodeSessionInputs,
	encodeSessionInputs,
	hasAutomationSessionInputs,
	IncomingAutomationEvent,
	incomingEventText,
	overrideAutomationSessionInputs,
	erasedOutputRead,
	renderStartingMessage,
	startingMessage,
} from "@checkfu/domain/Automation"
import type { MessageRefusal } from "../Session/SessionDoDef.ts"
import type { AutomationId } from "@checkfu/domain/Automation"
import type { AutomationClientService } from "./AutomationClient.ts"
import { submittedSessionEventId } from "@checkfu/domain/Session"
import type { SessionId } from "@checkfu/domain/Session"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { BudgetStop } from "@checkfu/sdk/Schemas"
import type { WorkspaceId, AutomationRunStep, AutomationNode } from "@checkfu/sdk/Schemas"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { outliveInterrupt } from "../CloudflareWaitUntil.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { AutomationDetailsRecord } from "./AutomationStore.ts"
import { storedTriggerContext } from "./AutomationRunRecords.ts"
import type { StoredRunTrigger } from "./AutomationRunRecords.ts"
import { FREE_WORKSPACE_BUDGET, PRICE_RUN_MODELS, RAISE_RUN_BUDGET } from "./AutomationRunUsage.ts"
import type { makeRunUsage } from "./AutomationRunUsage.ts"

/** How often a turn the running-session limit refused is tried again. */
export const RUNNING_SLOT_POLL = Duration.seconds(1)

const SETTLEMENT_EVENTS = [
	"agent.message",
	"session.error",
	"session.status_idle",
	"session.status_terminated",
]

/** Whether a message in a step's own session is the step's: its first messages, or a revision. */
const isStepMessage = (sessionId: SessionId, eventId: string) =>
	eventId.startsWith("workflow-revision/") ||
	[0, 1].some((index) => eventId === submittedSessionEventId(sessionId, `evt_initial_${index}`))

/**
 * Whether the step's own message started a turn: a revision is sent before the run stores its turn. A message
 * handed to a turn keeps its later place there, so only the first one counts.
 */
const startedByStep = Effect.fnUntraced(function* (
	session: ReturnType<SessionClient["Service"]["forSession"]>,
	sessionId: SessionId,
	turn: number,
) {
	const { data } = yield* session.listEvents({
		turn,
		types: ["user.message"],
		order: "desc",
		limit: 100,
	})
	// A session object still on an earlier release lists every turn, and every type.
	const first = data.filter((event) => event.turn === turn && event.type === "user.message").at(-1)
	return first !== undefined && isStepMessage(sessionId, first.eventId)
})

/**
 * Ends a step's work in its session: takes its waiting messages back, and interrupts the session's newest turn
 * if that is the step's. Another person may use the session too, and that person's turn goes on.
 */
export const stopStepTurn = Effect.fnUntraced(function* (
	sessions: SessionClient["Service"],
	sessionRunner: SessionRunner["Service"],
	workspaceId: WorkspaceId,
	sessionId: SessionId,
	turn: number,
) {
	const session = sessions.forSession(sessionId)
	for (const { inputId } of yield* session.listPendingInputs()) {
		if (isStepMessage(sessionId, inputId)) {
			yield* sessionRunner.cancelQueuedMessage(sessionId, inputId)
		}
	}
	// The turn can end as it is stopped, and the step's own revision can start the next one.
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const newest = (yield* session.getSnapshot())?.state.turn
		if (
			newest === undefined ||
			(newest !== turn && !(yield* startedByStep(session, sessionId, newest)))
		) {
			return
		}
		const stopped = yield* sessionRunner.sendUserInterrupt({
			session_id: sessionId,
			workspace_id: workspaceId,
			expected_turn: newest,
		})
		if (stopped.status !== "not_found") {
			return
		}
	}
})

const stoppedTurns = new Map([
	[
		"interrupted",
		"The agent's turn was interrupted before it finished. Rerun it if that was not intended.",
	],
	["retries_exhausted", "The agent's turn failed. Open its Session for the error."],
	[
		"refusal",
		"The model refused the request, or the agent repeated one tool call too often. Open its Session to see which.",
	],
	[
		"tool_limit",
		"The agent's turn made as many tool calls as the agent allows, so it was stopped.",
	],
])

const RAISE_SESSION_LIMIT =
	"Raise the limit its Session starts with: `item_spend_limit_micro_usd` on a `batch` step, or else `default_model_spend_limit_micro_usd` on the Agent. Then rerun."

/**
 * Which limit stopped the agent's turn, and the step that lets the workflow go on. The stop is null when a Session
 * object on another release names a limit this one does not know.
 */
const spendStopMessage = (
	type: "budget_reached" | "budget_unavailable",
	stop: BudgetStop | null | undefined,
): string => {
	const spent = type === "budget_reached"
	switch (stop?.limit) {
		case "workspace":
			return spent
				? `A budget of the workspace that covers the agent's turn is spent, so the turn was stopped. ${FREE_WORKSPACE_BUDGET}`
				: `A budget of the workspace covers a model request of unknown price, so the agent's turn was stopped. ${FREE_WORKSPACE_BUDGET}`
		case "automation_run":
			return spent
				? `The run, or a run above it, has reached its budget, so the agent's turn was stopped. ${RAISE_RUN_BUDGET}`
				: `A model request that the run's budget covers has no known cost and no known maximum, so the agent's turn was stopped. ${PRICE_RUN_MODELS}`
		case "session":
			return spent
				? `The Session of the agent's turn has reached its model spend limit, so the turn was stopped. ${RAISE_SESSION_LIMIT}`
				: "The Session of the agent's turn has a model spend limit and a request of unknown price, so the turn was stopped. Use a model with a known price or remove the limit, then rerun."
		case "run":
		case "parent_session":
		case undefined:
			return spent || stop !== undefined
				? "A spend limit stopped the agent's turn. Open its Session to see which."
				: "A spend limit of the agent's turn could not be read, so the turn was stopped. Rerun later."
	}
}

/** What a step says that found no free slot in time. */
export const runningLimitMessage = (limit: number) =>
	`The workspace runs its limit of ${limit} sessions at once, and no slot freed before the step's timeout.`

const runningLimitReached = (limit: number) => ({
	opened: false as const,
	error_type: ERROR_CODES.workspaceConcurrencyLimited,
	message: runningLimitMessage(limit),
	unrecoverable: false,
})

/** A turn a step sent, and the Session and Agent version it runs in. */
export interface SentTurn {
	readonly session_id: SessionId
	readonly turn: number
	readonly agent: { readonly id: string; readonly version: number }
}

/** A turn the workspace's running-session limit refuses waits for a free slot, up to the step's timeout. */
export const whenRunningSlotFrees = <A>(
	start: Effect.Effect<A>,
	limited: (result: A) => boolean,
	timeoutSeconds: number,
) =>
	timeoutSeconds <= 0
		? start
		: start.pipe(
				Effect.repeat({
					schedule: Schedule.spaced(RUNNING_SLOT_POLL).pipe(
						Schedule.upTo({ duration: Duration.seconds(timeoutSeconds) }),
					),
					while: limited,
				}),
			)

const decodeIncomingEvent = Schema.decodeUnknownOption(IncomingAutomationEvent)

const AgentTextPayload = Schema.fromJsonString(
	Schema.Struct({
		content: Schema.Array(Schema.Struct({ text: Schema.String })),
	}),
)
const decodeAgentTextPayload = Schema.decodeUnknownOption(AgentTextPayload)

const StatusIdlePayload = Schema.fromJsonString(
	Schema.Struct({
		stop_reason: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
		interrupted_by_user: Schema.optionalKey(Schema.Boolean),
		budget_stop: Schema.optionalKey(Schema.Unknown),
	}),
)
const decodeBudgetStop = Schema.decodeUnknownOption(BudgetStop)
const decodeStatusIdlePayload = Schema.decodeUnknownOption(StatusIdlePayload)

const SessionErrorPayload = Schema.fromJsonString(
	Schema.Struct({
		error: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
	}),
)
const decodeSessionErrorPayload = Schema.decodeUnknownOption(SessionErrorPayload)

/** Opens or finds the Session an agent step runs in, and reads how a turn of it ended. */
export const makeAgentSessions = Effect.fnUntraced(function* ({
	withRuntime,
	refusedByRunBudget,
}: {
	readonly withRuntime: <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => Effect.Effect<A, E>
	readonly refusedByRunBudget: ReturnType<typeof makeRunUsage>["refusedByRunBudget"]
}) {
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	const sessionRunner = yield* SessionRunner
	const sessionInputsOpt = yield* Effect.serviceOption(SessionInputs)

	/** The turn of a step's prompt, when its session has it: a run can be cut before it stores that turn. */
	const sentTurn = Effect.fnUntraced(function* (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		promptIndex: number,
	) {
		if ((yield* sessionRunner.getSession(sessionId, workspaceId)) === null) {
			return undefined
		}
		const run = yield* sessions
			.forSession(sessionId)
			.getRunForEvent(submittedSessionEventId(sessionId, `evt_initial_${promptIndex}`))
		return run?.turn
	})

	const openAgentSession = Effect.fnUntraced(function* (params: {
		readonly workspaceId: WorkspaceId
		readonly automationId: AutomationId
		readonly runId: string
		readonly rootRunId: string
		readonly branchId?: string
		readonly automationName: string
		readonly details: AutomationDetailsRecord
		readonly trigger: StoredRunTrigger
		readonly nodeId: string
		readonly node: Extract<AutomationNode, { readonly type: "agent" }> | undefined
		readonly steps: ReadonlyArray<AutomationRunStep>
		readonly candidateSessionId: SessionId
		/** A batch item's message, already rendered: its Session is its own. */
		readonly itemPrompt?: string
		/** The model spend limit each batch item's Session starts with, in place of the Agent's default. */
		readonly itemSpendLimit?: number
		readonly itemOutputSchema?: Schema.JsonObject
		readonly budgeted: boolean
		/** The run ends here, so it ends as this Session's first turn does. */
		readonly endsRun?: boolean
		/** Stores the turn an opened Session has. An interrupt of the step does not come between the send and this. */
		readonly keepTurn?: (sent: SentTurn) => Effect.Effect<void>
	}): Effect.fn.Return<
		| ({ readonly opened: true } & SentTurn)
		| {
				readonly opened: false
				readonly error_type: string
				readonly message: string
				readonly unrecoverable: boolean
		  }
	> {
		const { keepTurn = () => Effect.void } = params
		const agentId = params.node?.agent?.id ?? (params.details.agent_id || null)
		const agentVersion =
			params.node?.agent?.version ??
			(params.details.agent_version > 0 ? params.details.agent_version : null)
		const incomingEvent =
			params.itemPrompt === undefined
				? Option.getOrUndefined(decodeIncomingEvent(params.trigger.trigger_payload))
				: undefined
		const refused = (yield* tenants.workspacePaused(params.workspaceId))
			? {
					error_type: ERROR_CODES.workspacePaused,
					message: "The workspace is paused and is not starting new work.",
				}
			: params.budgeted
				? yield* refusedByRunBudget(params.rootRunId)
				: undefined
		if (refused !== undefined) {
			// An event's own text comes before the prompt, and can have another turn.
			const turn = yield* sentTurn(
				params.candidateSessionId,
				params.workspaceId,
				incomingEvent === undefined ? 0 : 1,
			)
			if (turn === undefined || agentId === null || agentVersion === null) {
				return { opened: false as const, ...refused, unrecoverable: false }
			}
			const kept = {
				session_id: params.candidateSessionId,
				turn,
				agent: { id: agentId, version: agentVersion },
			}
			yield* outliveInterrupt(keepTurn(kept))
			return { opened: true as const, ...kept }
		}
		if (agentId === null || agentVersion === null) {
			return {
				opened: false as const,
				error_type: AGENT_UNAVAILABLE,
				message: AGENT_UNAVAILABLE_MESSAGE,
				unrecoverable: false,
			}
		}
		const environmentId = params.node?.environment_id ?? (params.details.environment_id || null)
		if (environmentId === null) {
			return {
				opened: false as const,
				error_type: ENVIRONMENT_UNAVAILABLE,
				message: ENVIRONMENT_UNAVAILABLE_MESSAGE,
				unrecoverable: false,
			}
		}
		const promptText = params.itemPrompt ?? params.node?.prompt ?? (params.details.text || null)
		if (promptText === null) {
			return {
				opened: false as const,
				error_type: "graph_unusable",
				message: `Step ${params.nodeId} has no prompt. Write one in the step, or a default prompt for the automation.`,
				unrecoverable: false,
			}
		}
		const erased =
			params.itemPrompt === undefined ? erasedOutputRead([promptText], params.steps) : undefined
		if (erased !== undefined) {
			return { opened: false as const, ...erased }
		}
		const context = () => storedTriggerContext(params.trigger)
		const rendered =
			params.itemPrompt === undefined
				? renderStartingMessage(promptText, context, params.steps)
				: startingMessage(params.itemPrompt)
		if (!rendered.ok) {
			return {
				opened: false as const,
				error_type: rendered.error_type,
				message: rendered.message,
				unrecoverable: false,
			}
		}
		// a batch item asks for a running slot once: its step tries again at its next pass
		const slotTimeoutSeconds = params.itemPrompt === undefined ? (params.node?.timeout ?? 3600) : 0

		const sessionId = params.candidateSessionId
		const budgetedRun = params.budgeted ? { budget_run_id: params.rootRunId } : {}
		const endedRun = params.endsRun === true ? { ends_run_id: params.runId } : {}
		const sessionGone = {
			opened: false as const,
			error_type: RESOURCE_UNAVAILABLE,
			message: "The session was archived or deleted before it got the message.",
			unrecoverable: false,
		}
		const refusedBy = (refusal: MessageRefusal) => {
			switch (refusal.status) {
				case "workspace_paused":
					return {
						opened: false as const,
						error_type: ERROR_CODES.workspacePaused,
						message: "The workspace is paused and is not starting new work.",
						unrecoverable: false,
					}
				case "queue_full":
					return {
						opened: false as const,
						...(refusal.awaiting_action === true
							? {
									error_type: ERROR_CODES.sessionAwaitingAction,
									message: "The session is waiting for an action and takes no message.",
								}
							: {
									error_type: ERROR_CODES.sessionQueueFull,
									message: "The session has too many waiting messages.",
								}),
						unrecoverable: false,
					}
				case "not_found":
				case "terminated":
					return sessionGone
			}
		}
		// Resolve session inputs if present
		const rawInputs =
			params.details.session_inputs_json !== "" && params.details.session_inputs_json !== "{}"
				? params.details.session_inputs_json
				: undefined
		let resolvedInputsJson = rawInputs
		if (params.node !== undefined && hasAutomationSessionInputs(params.node)) {
			const base =
				resolvedInputsJson === undefined
					? NO_SESSION_INPUTS
					: Option.getOrUndefined(decodeSessionInputs(resolvedInputsJson))
			if (base === undefined) {
				return {
					opened: false as const,
					error_type: RESOURCE_UNAVAILABLE,
					message: "The agent's resolved session inputs cannot be read.",
					unrecoverable: false,
				}
			}
			const encoded = encodeSessionInputs(overrideAutomationSessionInputs(base, params.node))
			if (encoded === undefined) {
				return {
					opened: false as const,
					error_type: RESOURCE_UNAVAILABLE,
					message: "The agent's resolved session inputs cannot be stored.",
					unrecoverable: false,
				}
			}
			resolvedInputsJson = encoded
		}

		const startFirstTurn = Effect.fnUntraced(function* () {
			const kept = (turn: number): SentTurn => ({
				session_id: sessionId,
				turn: Math.max(1, turn),
				agent: { id: agentId, version: agentVersion },
			})
			const sent = yield* whenRunningSlotFrees(
				outliveInterrupt(
					sessionRunner
						.sendInitialMessages({
							session_id: sessionId,
							workspace_id: params.workspaceId,
							automationId: params.automationId,
							messages: [
								...(incomingEvent === undefined
									? []
									: [{ text: incomingEventText(incomingEvent), incoming_event: incomingEvent }]),
								{ text: rendered.text },
							],
							...(params.itemOutputSchema === undefined
								? {}
								: { output: { schema: params.itemOutputSchema, retries: 1 } }),
						})
						.pipe(
							Effect.tap((result) =>
								result.concurrency_limited === undefined && result.refused === undefined
									? keepTurn(kept(result.turn))
									: Effect.void,
							),
						),
				),
				(result) => result.concurrency_limited !== undefined,
				slotTimeoutSeconds,
			)
			if (sent.concurrency_limited !== undefined) {
				return runningLimitReached(sent.concurrency_limited.limit)
			}
			if (sent.refused !== undefined) {
				return refusedBy(sent.refused)
			}
			return { opened: true as const, ...kept(sent.turn) }
		})

		const sessionInputs = Option.getOrUndefined(sessionInputsOpt)
		const openWithInputs = Effect.fnUntraced(function* (
			service: NonNullable<typeof sessionInputs>,
			inputs: string,
		) {
			const opened = yield* Effect.result(
				withRuntime(
					service.open({
						session_id: sessionId,
						workspace_id: params.workspaceId,
						automation_id: params.automationId,
						automation_run: {
							run_id: params.rootRunId,
							automation_id: params.automationId,
							...(params.branchId === undefined ? {} : { branch_id: params.branchId }),
							node: params.nodeId,
						},
						...budgetedRun,
						...endedRun,
						agent_id: agentId,
						agent_version: agentVersion,
						environment_id: environmentId,
						title: params.automationName,
						inputs,
						...(params.itemSpendLimit === undefined
							? {}
							: { model_spend_limit_micro_usd: params.itemSpendLimit }),
					}),
				),
			)
			if (Result.isFailure(opened)) {
				const err = opened.failure
				if (err._tag === "SessionInputsRefused") {
					return {
						opened: false as const,
						error_type: err.error_type,
						message: err.message,
						unrecoverable: err.unrecoverable,
					}
				}
				return {
					opened: false as const,
					error_type: RESOURCE_UNAVAILABLE,
					message: "The automation's session inputs are temporarily unavailable.",
					unrecoverable: false,
				}
			}
			return yield* startFirstTurn()
		})
		if (resolvedInputsJson !== undefined && sessionInputs !== undefined) {
			return yield* openWithInputs(sessionInputs, resolvedInputsJson)
		}

		// Direct SessionRunner open when no custom session_inputs are needed
		if ((yield* sessionRunner.getSession(sessionId, params.workspaceId)) !== null) {
			return yield* startFirstTurn()
		}
		const tenant = tenants.forTenant(params.workspaceId)
		const agentHead = yield* tenant.getAgentV2(agentId)
		if (
			agentHead === null ||
			agentHead.workspace_id !== params.workspaceId ||
			agentHead.status === "archived" ||
			agentVersion < 1 ||
			agentVersion > agentHead.version
		) {
			return {
				opened: false as const,
				error_type: AGENT_UNAVAILABLE,
				message: AGENT_UNAVAILABLE_MESSAGE,
				unrecoverable: true,
			}
		}
		const agentVer =
			agentVersion === agentHead.version
				? null
				: yield* tenant.getAgentVersionV2(agentId, agentVersion)
		if (agentVersion !== agentHead.version && agentVer === null) {
			return {
				opened: false as const,
				error_type: AGENT_UNAVAILABLE,
				message: AGENT_UNAVAILABLE_MESSAGE,
				unrecoverable: true,
			}
		}
		const env = yield* tenant.getEnvironmentV2(environmentId)
		if (env === null || env.workspace_id !== params.workspaceId || env.status !== "active") {
			return {
				opened: false as const,
				error_type: ENVIRONMENT_UNAVAILABLE,
				message: ENVIRONMENT_UNAVAILABLE_MESSAGE,
				unrecoverable: true,
			}
		}
		// The Agent's pinned Skills are mounted like those of a Session opened through the API.
		const defaultInputs = encodeSessionInputs(NO_SESSION_INPUTS)
		if (sessionInputs !== undefined && defaultInputs !== undefined) {
			return yield* openWithInputs(sessionInputs, defaultInputs)
		}
		const opened = yield* sessionRunner
			.openSession({
				session_id: sessionId,
				workspace_id: params.workspaceId,
				agent_id: agentId,
				agent_version: agentVersion,
				environment_id: environmentId,
				harness: agentVer?.harness ?? agentHead.harness,
				model: agentVer?.model_id ?? agentHead.model_id,
				agent_default_model_spend_limit_micro_usd: (agentVer ?? agentHead)
					.default_model_spend_limit_micro_usd,
				...(params.itemSpendLimit === undefined
					? {}
					: { model_spend_limit_micro_usd: params.itemSpendLimit }),
				title: params.automationName,
				metadata_json: "{}",
				resources: [],
				mcp_server_credentials: [],
				machine_credentials: [],
				vault_ids: [],
				automation_run: {
					automation_id: params.automationId,
					run_id: params.rootRunId,
					...(params.branchId === undefined ? {} : { branch_id: params.branchId }),
					node: params.nodeId,
				},
				...budgetedRun,
				...endedRun,
			})
			.pipe(Effect.result)
		if (Result.isFailure(opened)) {
			return {
				opened: false as const,
				error_type: RESOURCE_UNAVAILABLE,
				message: opened.failure.message,
				unrecoverable: true,
			}
		}
		return yield* startFirstTurn()
	})

	/** Whether someone took the step's message back while it waited for this turn. */
	const tookMessageBack = Effect.fnUntraced(function* (sessionId: SessionId, turn: number) {
		const page = yield* sessions.forSession(sessionId).listEvents({
			turn,
			types: ["user.message", "user.message_cancelled"],
			limit: 100,
		})
		const events = page.data.filter((event) => event.turn === turn)
		return (
			events.some(
				({ type, eventId }) =>
					type === "user.message_cancelled" &&
					isStepMessage(sessionId, eventId.slice(0, -"_cancelled".length)),
			) &&
			!events.some(
				({ type, eventId }) => type === "user.message" && isStepMessage(sessionId, eventId),
			)
		)
	})

	const readSettledAgentTurn = Effect.fnUntraced(function* (
		sessionId: SessionId,
		turn: number,
		agent: { readonly id: string; readonly version: number },
		timeoutSeconds: number,
		workspaceId: WorkspaceId,
		/** only asks whether the turn has settled; undefined while it runs and is not yet overdue */
		ask?: { readonly overdue: boolean },
	) {
		const settled = yield* sessionRunner.waitForTurnSettlement(
			sessionId,
			turn,
			ask === undefined ? Duration.seconds(timeoutSeconds) : Duration.zero,
		)
		const newest = settled.snapshot?.turn ?? turn
		// Another person's waiting message starts its turn as soon as the step's ends.
		const over = settled.settled || newest > turn
		if ((over || newest < turn) && (yield* tookMessageBack(sessionId, turn))) {
			return {
				exit: "error" as const,
				session_id: sessionId,
				agent,
				error: {
					type: "workflow_agent_message_cancelled",
					message:
						"The step's message was taken back before the agent read it. Rerun it if that was not intended.",
				},
			}
		}
		if (!over) {
			if (ask?.overdue === false) {
				return undefined
			}
			yield* stopStepTurn(sessions, sessionRunner, workspaceId, sessionId, turn).pipe(
				Effect.ignoreCause,
			)
			return {
				exit: "error" as const,
				session_id: sessionId,
				agent,
				error: {
					type: "workflow_agent_timeout",
					message: "The agent did not finish before its timeout.",
				},
			}
		}
		const page = yield* sessions.forSession(sessionId).listEvents({
			order: "desc",
			turn,
			types: SETTLEMENT_EVENTS,
			limit: 32,
		})
		// A session object still on the previous release lists every turn.
		const turnEvents = page.data.filter((ev) => ev.turn === turn)
		const agentMsg = turnEvents.find((ev) => ev.type === "agent.message")
		const output =
			agentMsg === undefined
				? undefined
				: Option.map(decodeAgentTextPayload(agentMsg.payloadJson), (p) =>
						p.content.map((b) => b.text).join(""),
					).pipe(Option.getOrUndefined)
		const errorRow = turnEvents.find((ev) => ev.type === "session.error")
		const errorPayload =
			errorRow === undefined
				? undefined
				: Option.getOrUndefined(decodeSessionErrorPayload(errorRow.payloadJson))?.error
		const terminatedRow = turnEvents.find((ev) => ev.type === "session.status_terminated")
		const idleRow = turnEvents.find((ev) => ev.type === "session.status_idle")
		const idlePayload =
			idleRow === undefined
				? undefined
				: Option.getOrUndefined(decodeStatusIdlePayload(idleRow.payloadJson))
		const stopType =
			idlePayload?.interrupted_by_user === true ? "interrupted" : idlePayload?.stop_reason?.type

		if (
			(newest === turn && settled.snapshot?.requires_action === true) ||
			stopType === "requires_action"
		) {
			return {
				exit: "needs_action" as const,
				session_id: sessionId,
				agent,
				output: output ?? "",
			}
		}
		if (
			terminatedRow !== undefined ||
			errorPayload !== undefined ||
			(stopType !== undefined && stopType !== "end_turn" && stopType !== "max_tokens")
		) {
			return {
				exit: "error" as const,
				session_id: sessionId,
				agent,
				...(output === undefined ? {} : { output }),
				error: errorPayload ?? {
					type: stopType ?? "workflow_agent_error",
					message:
						stopType === "budget_reached" || stopType === "budget_unavailable"
							? spendStopMessage(
									stopType,
									idlePayload?.budget_stop === undefined
										? undefined
										: Option.getOrNull(decodeBudgetStop(idlePayload.budget_stop)),
								)
							: (stoppedTurns.get(stopType ?? "") ?? "The agent did not finish the turn."),
				},
			}
		}
		return {
			exit: "done" as const,
			session_id: sessionId,
			agent,
			...(output === undefined ? {} : { output }),
		}
	})

	/**
	 * Stops a turn that was just stored if its run was cancelled. A cancel marks the run before it looks for
	 * stored turns, so one of the two finds the turn.
	 */
	const stoppedByCancel = Effect.fnUntraced(function* (
		run: ReturnType<AutomationClientService["forRun"]>,
		workspaceId: WorkspaceId,
		sent: SentTurn,
	) {
		const { cancel_requested } = yield* run.getDetails()
		if (cancel_requested) {
			yield* stopStepTurn(sessions, sessionRunner, workspaceId, sent.session_id, sent.turn).pipe(
				Effect.ignoreCause,
			)
		}
		return cancel_requested
	})

	return { openAgentSession, readSettledAgentTurn, stoppedByCancel }
})

/** How a step reaches the Session of an agent. */
export type AgentSessions = Effect.Success<ReturnType<typeof makeAgentSessions>>
