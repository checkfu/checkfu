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
import { SessionId, submittedSessionEventId } from "@checkfu/domain/Session"
import type { SessionViewSnapshot } from "@checkfu/domain/Session"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { WorkspaceId, AutomationRunStep, AutomationNode } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { isObjectUpdating } from "../Placement.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { keyedSession } from "../Session/SessionKey.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import type { SessionEventRow } from "../Session/SessionStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { AutomationClientService } from "./AutomationClient.ts"
import type { AutomationConfigRecord, AutomationDetailsRecord } from "./AutomationStore.ts"
import { storedTriggerContext, parseRunPosition } from "./AutomationRunRecords.ts"
import type { StoredRunTrigger, StoredRunPosition } from "./AutomationRunRecords.ts"
import type { makeRunUsage } from "./AutomationRunUsage.ts"

/** How often a step asks whether its message still waits behind another turn. */
const WAITING_MESSAGE_POLL_SECONDS = 15

/** How often a turn the running-session limit refused is tried again. */
export const RUNNING_SLOT_POLL = Duration.seconds(1)

const SETTLEMENT_EVENTS = [
	"agent.message",
	"session.error",
	"session.status_idle",
	"session.status_terminated",
]

const stoppedTurns = new Map([
	[
		"interrupted",
		"The agent's turn was interrupted before it finished. Rerun it if that was not intended.",
	],
	["retries_exhausted", "The agent's turn failed. Open its Session for the error."],
	[
		"budget_reached",
		"A budget that applies to the agent's turn is spent, so the turn was stopped. Raise the budget or wait for its next period.",
	],
	[
		"budget_unavailable",
		"The spend of the agent's turn could not be checked against its budget, so the turn was stopped. Try again later.",
	],
	[
		"refusal",
		"The model refused the request, or the agent repeated one tool call too often. Open its Session to see which.",
	],
	[
		"tool_limit",
		"The agent's turn made as many tool calls as the agent allows, so it was stopped.",
	],
])

/** What a step says that found no free slot in time. */
export const runningLimitMessage = (limit: number) =>
	`The workspace runs its limit of ${limit} sessions at once, and no slot freed before the step's timeout.`

const runningLimitReached = (limit: number) => ({
	opened: false as const,
	error_type: ERROR_CODES.workspaceConcurrencyLimited,
	message: runningLimitMessage(limit),
	unrecoverable: false,
})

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
	}),
)
const decodeStatusIdlePayload = Schema.decodeUnknownOption(StatusIdlePayload)

const SessionErrorPayload = Schema.fromJsonString(
	Schema.Struct({
		error: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
	}),
)
const decodeSessionErrorPayload = Schema.decodeUnknownOption(SessionErrorPayload)

/** Opens or finds the Session an agent step runs in, and reads how a turn of it ended. */
export const makeAgentSessions = Effect.fnUntraced(function* ({
	automations,
	withRuntime,
	refusedByRunBudget,
}: {
	readonly automations: AutomationClientService
	readonly withRuntime: <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => Effect.Effect<A, E>
	readonly refusedByRunBudget: ReturnType<typeof makeRunUsage>["refusedByRunBudget"]
}) {
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	const sessionRunner = yield* SessionRunner
	const sessionInputsOpt = yield* Effect.serviceOption(SessionInputs)

	const openAgentSession = Effect.fnUntraced(function* (params: {
		readonly workspaceId: WorkspaceId
		readonly automationId: AutomationId
		readonly runId: string
		readonly rootRunId: string
		readonly branchId?: string
		readonly automationName: string
		readonly config: AutomationConfigRecord
		readonly details: AutomationDetailsRecord
		readonly trigger: StoredRunTrigger
		readonly nodeId: string
		readonly node: Extract<AutomationNode, { readonly type: "agent" }> | undefined
		readonly steps: ReadonlyArray<AutomationRunStep>
		readonly candidateSessionId: SessionId
		/** A batch item's message, already rendered: its Session is its own, whatever the automation reuses. */
		readonly itemPrompt?: string
		/** The model spend limit each batch item's Session starts with, in place of the Agent's default. */
		readonly itemSpendLimit?: number
		readonly itemOutputSchema?: Schema.JsonObject
		readonly budgeted: boolean
		/** The run ends here, so it ends as this Session's first turn does. */
		readonly endsRun?: boolean
	}): Effect.fn.Return<
		| {
				readonly opened: true
				readonly session_id: SessionId
				readonly turn: number
				/** The message sent; a session's first turn that belongs to the step alone needs none. */
				readonly message_id?: string | undefined
				readonly agent: { readonly id: string; readonly version: number }
		  }
		| {
				readonly opened: false
				readonly error_type: string
				readonly message: string
				readonly unrecoverable: boolean
		  }
	> {
		if (yield* tenants.workspacePaused(params.workspaceId)) {
			return {
				opened: false as const,
				error_type: ERROR_CODES.workspacePaused,
				message: "The workspace is paused and is not starting new work.",
				unrecoverable: false,
			}
		}
		const refused = params.budgeted ? yield* refusedByRunBudget(params.rootRunId) : undefined
		if (refused !== undefined) {
			return { opened: false as const, ...refused, unrecoverable: false }
		}
		const agentId = params.node?.agent?.id ?? (params.details.agent_id || null)
		const agentVersion =
			params.node?.agent?.version ??
			(params.details.agent_version > 0 ? params.details.agent_version : null)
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
		const incomingEvent =
			params.itemPrompt === undefined
				? Option.getOrUndefined(decodeIncomingEvent(params.trigger.trigger_payload))
				: undefined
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

		const sessionKey =
			params.itemPrompt !== undefined ||
			params.config.reuseKey === null ||
			params.config.reuseKey === ""
				? undefined
				: params.config.reuseKey
		let sessionId = params.candidateSessionId
		if (sessionKey !== undefined) {
			// The key moves on once its Session is archived or deleted, so the run keeps the one it took
			// for this step: a drive that takes the step up again asks that Session.
			const runStub = automations.forRun(params.runId)
			const position = parseRunPosition((yield* runStub.getDetails()).position_json)
			const kept = position.keyed_session
			if (kept?.step === params.candidateSessionId) {
				sessionId = SessionId.make(kept.session_id)
			} else {
				sessionId = (yield* keyedSession(sessionKey, params.workspaceId, (id) =>
					sessions.forSession(id).slot(),
				).pipe(Effect.orDie)).id
				yield* runStub.patchDetails({
					position_json: JSON.stringify({
						...position,
						keyed_session: { step: params.candidateSessionId, session_id: sessionId },
					} satisfies StoredRunPosition),
				})
			}
		}
		// A Session reused by key spends for several runs, so no one run's budget holds it.
		const budgetedRun =
			params.budgeted && sessionKey === undefined ? { budget_run_id: params.rootRunId } : {}
		const endedRun =
			params.endsRun === true && sessionKey === undefined ? { ends_run_id: params.runId } : {}
		// The same for every drive of the step, so the Session keeps one message.
		const eventId = `workflow-message/${params.candidateSessionId}`
		const sessionName = sessionKey === undefined ? "session" : "reused session"
		const sessionGone = {
			opened: false as const,
			error_type: RESOURCE_UNAVAILABLE,
			message: `The ${sessionName} was archived or deleted before it got the message.`,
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
									message: `The ${sessionName} is waiting for an action and takes no message.`,
								}
							: {
									error_type: ERROR_CODES.sessionQueueFull,
									message: `The ${sessionName} has too many waiting messages.`,
								}),
						unrecoverable: false,
					}
				case "not_found":
				case "terminated":
					return sessionGone
			}
		}
		const sendToKeyed = Effect.fnUntraced(function* () {
			const sent = yield* whenRunningSlotFrees(
				sessionRunner.sendUserMessage({
					session_id: sessionId,
					workspace_id: params.workspaceId,
					automationId: params.automationId,
					text: rendered.text,
					event_id: eventId,
				}),
				(result) => result.status === "concurrency_limited",
				slotTimeoutSeconds,
			)
			switch (sent.status) {
				case "ok":
					return {
						opened: true as const,
						session_id: sessionId,
						turn: sent.turn,
						message_id: eventId,
						agent: { id: agentId, version: agentVersion },
					}
				case "concurrency_limited":
					return runningLimitReached(sent.limit)
				default:
					return refusedBy(sent)
			}
		})
		if (sessionKey !== undefined) {
			const existing = yield* sessionRunner.getSession(sessionId, params.workspaceId)
			if (existing === null && (yield* sessions.forSession(sessionId).slot()) === "deleted") {
				return sessionGone
			}
			if (existing !== null && existing.turn > 0) {
				const opener = existing.automation_run
				if (
					params.node?.then === undefined &&
					opener?.automation_id === params.automationId &&
					opener.run_id === params.rootRunId &&
					opener.branch_id === params.branchId &&
					opener.node === params.nodeId
				) {
					// v0.0.9 opened it for this step and numbered its first messages: an incoming event, then the prompt.
					const promptId = submittedSessionEventId(
						sessionId,
						`evt_initial_${incomingEvent === undefined ? 0 : 1}`,
					)
					const firstTurn = yield* sessions
						.forSession(sessionId)
						.readTurnEvents(1, ["user.message"])
					const sentIds = new Set(
						firstTurn.flatMap((event) => (event.type === "user.message" ? [event.eventId] : [])),
					)
					if (sentIds.has(promptId) && !sentIds.has(eventId)) {
						return {
							opened: true as const,
							session_id: sessionId,
							turn: 1,
							message_id: promptId,
							agent: { id: agentId, version: agentVersion },
						}
					}
				}
				return yield* sendToKeyed()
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
			const sent = yield* whenRunningSlotFrees(
				sessionRunner.sendInitialMessages({
					session_id: sessionId,
					workspace_id: params.workspaceId,
					automationId: params.automationId,
					messages: [
						...(incomingEvent === undefined
							? []
							: [{ text: incomingEventText(incomingEvent), incoming_event: incomingEvent }]),
						{ text: rendered.text, ...(sessionKey === undefined ? {} : { event_id: eventId }) },
					],
					...(params.itemOutputSchema === undefined
						? {}
						: { output: { schema: params.itemOutputSchema, retries: 1 } }),
				}),
				(result) => result.concurrency_limited !== undefined,
				slotTimeoutSeconds,
			)
			if (sent.concurrency_limited !== undefined) {
				return runningLimitReached(sent.concurrency_limited.limit)
			}
			// Its first turn has started already: by an earlier drive of this step, or by another run.
			if (sessionKey !== undefined && !sent.started) {
				return yield* sendToKeyed()
			}
			if (sent.refused !== undefined) {
				return refusedBy(sent.refused)
			}
			return {
				opened: true as const,
				session_id: sessionId,
				turn: Math.max(1, sent.turn),
				...(sessionKey === undefined ? {} : { message_id: eventId }),
				agent: { id: agentId, version: agentVersion },
			}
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
						...(sessionKey === undefined ? {} : { key: sessionKey }),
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
				...(sessionKey === undefined ? {} : { key: sessionKey }),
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

	/** The turn that holds a step's message now, or null once the message was taken back. */
	const turnOfMessage = Effect.fnUntraced(function* (
		sessionId: SessionId,
		turn: number,
		messageId: string | undefined,
	) {
		const session = sessions.forSession(sessionId)
		const run = messageId === undefined ? null : yield* session.getRunForEvent(messageId)
		if (run !== null) {
			return run.turn
		}
		const { data } = yield* session.listEvents({
			turn,
			types: ["user.message", "user.message_cancelled"],
			limit: 100,
		})
		const events = data.filter((event) => event.turn === turn)
		// Without its ID, a message is known to be gone only when no other waits for the same turn.
		return events.some((event) =>
			messageId === undefined
				? event.type === "user.message_cancelled"
				: event.eventId === `${messageId}_cancelled`,
		) &&
			(messageId !== undefined || !events.some(({ type }) => type === "user.message"))
			? null
			: turn
	})

	const readSettledAgentTurn = Effect.fnUntraced(function* (
		sessionId: SessionId,
		sentFor: number,
		messageId: string | undefined,
		agent: { readonly id: string; readonly version: number },
		timeoutSeconds: number,
		workspaceId: WorkspaceId,
		/** only asks whether the turn has settled; undefined while it runs and is not yet overdue */
		ask?: { readonly overdue: boolean },
	) {
		let turn = sentFor
		let turnEvents: ReadonlyArray<SessionEventRow> = []
		let snapshot: SessionViewSnapshot | null = null
		let waitedSeconds = 0
		for (;;) {
			// A message that waits behind another turn can be taken back or handed to it, which no turn's end tells.
			const waits: boolean = waitedSeconds === 0 || (snapshot?.turn ?? turn) < turn
			const seconds: number =
				ask === undefined
					? Math.min(
							timeoutSeconds - waitedSeconds,
							waits ? WAITING_MESSAGE_POLL_SECONDS : Infinity,
						)
					: 0
			const askedAt = yield* Clock.currentTimeMillis
			const waited: Effect.Success<ReturnType<typeof sessionRunner.waitForTurnSettlement>> =
				yield* sessionRunner.waitForTurnSettlement(sessionId, turn, Duration.seconds(seconds))
			// A turn can settle long before the time asked for, and its message can go on to another turn.
			waitedSeconds += waited.settled
				? Math.max(0, (yield* Clock.currentTimeMillis) - askedAt) / 1000
				: seconds
			snapshot = waited.snapshot
			const over: boolean = waited.settled || (snapshot?.turn ?? 0) > turn
			if (over) {
				const page = yield* sessions.forSession(sessionId).listEvents({
					order: "desc",
					turn,
					types: SETTLEMENT_EVENTS,
					limit: 32,
				})
				// A session object still on the previous release lists every turn.
				turnEvents = page.data.filter((ev) => ev.turn === turn)
			}
			// The turn can hold other people's messages too, so its end alone does not say that it read this one.
			if (
				over
					? messageId !== undefined || turnEvents.length === 0
					: (snapshot?.turn ?? turn) !== turn
			) {
				const holder = yield* turnOfMessage(sessionId, turn, messageId)
				if (holder === null) {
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
				if (holder !== turn) {
					turn = holder
					continue
				}
			}
			if (over) {
				break
			}
			if (ask?.overdue === false) {
				return undefined
			}
			if (
				ask === undefined &&
				waitedSeconds < timeoutSeconds &&
				snapshot?.status !== "terminated"
			) {
				continue
			}
			const updating = yield* sessionRunner
				.stopMessage({
					session_id: sessionId,
					workspace_id: workspaceId,
					turn: sentFor,
					...(messageId === undefined ? {} : { message_id: messageId }),
				})
				.pipe(
					Effect.as(false),
					Effect.catchCause((cause) => Effect.succeed(isObjectUpdating(Cause.squash(cause)))),
				)
			// The session's object is still on the release before this one, so the step asks again.
			if (updating && ask !== undefined) {
				return undefined
			}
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
			(snapshot?.turn === turn && snapshot.requires_action === true) ||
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
					message: stoppedTurns.get(stopType ?? "") ?? "The agent did not finish the turn.",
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

	return { openAgentSession, readSettledAgentTurn }
})

/** The two ways a step reaches the Session of an agent. */
export type AgentSessions = Effect.Success<ReturnType<typeof makeAgentSessions>>
