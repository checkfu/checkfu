import { droppedMessages } from "@checkfu/sdk/DroppedMessages"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	emptySessionFold,
	foldSessionEvent,
	outstandingCalls,
	startsQueuedTurn,
} from "@checkfu/sdk/SessionFold"
import type { SessionFold, SessionFoldEvent } from "@checkfu/sdk/SessionFold"
import type { ShownCall } from "./SessionsConnectAnswer.ts"

interface TurnFailure {
	readonly turn: number
	readonly message: string
}

interface TurnErrorSnapshot {
	readonly turn: number
	readonly message: string
	readonly retryStatus: string | undefined
}

export interface AwaitingAction {
	readonly turn: number
	readonly seq: number | undefined
	readonly toolUseIds: ReadonlyArray<string>
}

export const awaitingActionOf = (state: {
	readonly calls: SessionFold
}): AwaitingAction | undefined => {
	const { turn } = state.calls
	return turn.status === "paused"
		? { turn: turn.turn, seq: turn.seq, toolUseIds: Array.from(turn.outstanding) }
		: undefined
}

const pausedTurnOf = (state: { readonly calls: SessionFold }): number | undefined =>
	state.calls.turn.status === "paused" ? state.calls.turn.turn : undefined

const statusOf = (state: { readonly calls: SessionFold }): "idle" | "running" | "terminated" =>
	state.calls.ended ? "terminated" : state.calls.turn.status === "running" ? "running" : "idle"

export const observedTurnOf = (state: { readonly calls: SessionFold }): number =>
	state.calls.turn.turn

export const settledTurnOf = (state: { readonly calls: SessionFold }): number =>
	state.calls.settled.turn

export interface ConnectState {
	readonly trackPipedTurns: boolean
	readonly liveStatus: "idle" | "running" | "terminated"
	readonly liveTurn: number
	readonly liveStateVersion: number
	readonly lastProcessedSeq: number
	readonly targetTurn: number
	/** The turn each message sent here is answered in, by event ID. */
	readonly messageTurns: ReadonlyMap<string, number>
	/** Where waiting messages went while a send was in flight, for a receipt that comes after the event. Null when taken back. */
	readonly movedMessages: ReadonlyMap<string, number | null>
	readonly unsettledSubmittedTurns: ReadonlySet<number>
	readonly unsettledQueuedTurns: ReadonlySet<number>
	readonly firstSubmittedTurnFailure: TurnFailure | undefined
	readonly pendingTurnErrors: ReadonlyMap<number, string>
	readonly sendInFlight: boolean
	readonly latestTurnError: TurnErrorSnapshot | undefined
	readonly calls: SessionFold
	/** The waiting calls printed since the last typed line. */
	readonly shownCalls: ReadonlyMap<string, ShownCall>
	readonly ended: boolean
}

export interface SendSnapshot {
	readonly liveStatus: ConnectState["liveStatus"]
	readonly liveTurn: number
	readonly liveStateVersion: number
}

export interface SubmittedMessageReceipt {
	readonly id?: string
	readonly turn: number
	readonly queued: boolean | undefined
}

export interface SessionSnapshotSummary {
	readonly status: "idle" | "running" | "terminated"
	readonly turn: number
}

export type ConnectSessionEvent = SessionFoldEvent

export interface EventTransitionResult {
	readonly state: ConnectState
	readonly duplicate: boolean
	readonly shouldWakeWaiter: boolean
}

export type PipedSettlementAction =
	| "ended"
	| "settled"
	| "awaiting_action"
	| "check_halted_queue"
	| "wait"

export type HaltedQueueSnapshotDecision =
	| { readonly action: "continue_waiting" }
	| { readonly action: "retry_snapshot" }
	| { readonly action: "fail"; readonly message: string }
	| { readonly action: "unconfirmed"; readonly message: string }

export const createInitialConnectState = (init: {
	readonly trackPipedTurns: boolean
	readonly liveStatus: ConnectState["liveStatus"]
	readonly liveTurn: number
	readonly lastProcessedSeq: number
	readonly ended: boolean
	readonly calls?: SessionFold | undefined
}): ConnectState => ({
	trackPipedTurns: init.trackPipedTurns,
	liveStatus: init.liveStatus,
	liveTurn: init.liveTurn,
	liveStateVersion: 0,
	lastProcessedSeq: init.lastProcessedSeq,
	targetTurn: 0,
	messageTurns: new Map<string, number>(),
	movedMessages: new Map<string, number | null>(),
	unsettledSubmittedTurns: new Set<number>(),
	unsettledQueuedTurns: new Set<number>(),
	firstSubmittedTurnFailure: undefined,
	pendingTurnErrors: new Map<number, string>(),
	sendInFlight: false,
	latestTurnError: undefined,
	calls: init.calls ?? emptySessionFold("none"),
	shownCalls: new Map(),
	ended: init.ended,
})

export const markCallsShown = (
	state: ConnectState,
	printed: ReadonlyMap<string, ShownCall>,
): ConnectState => {
	const shownCalls = new Map(state.shownCalls)
	for (const [id, { call, whole }] of printed) {
		shownCalls.set(id, { call, whole: whole || shownCalls.get(id)?.whole === true })
	}
	return { ...state, shownCalls }
}

/** Starts a new typed line: only calls that still wait stay shown. */
export const beginTypedLine = (state: ConnectState): readonly [ConnectState, ConnectState] => {
	const waiting = outstandingCalls(state.calls)
	return [
		state,
		{
			...state,
			shownCalls: new Map(Array.from(state.shownCalls).filter(([id]) => waiting.has(id))),
		},
	]
}

const recordFirstFailure = (
	current: TurnFailure | undefined,
	turn: number,
	message: string,
): TurnFailure => (current === undefined || turn < current.turn ? { turn, message } : current)

const anySettled = (turns: Iterable<number>, settledTurn: number): boolean => {
	for (const turn of turns) {
		if (turn <= settledTurn) {
			return true
		}
	}
	return false
}

const pruneSettledTurns = (turns: ReadonlySet<number>, settledTurn: number): ReadonlySet<number> =>
	anySettled(turns, settledTurn)
		? new Set(Array.from(turns).filter((turn) => turn > settledTurn))
		: turns

const pruneSettledErrors = (
	errors: ReadonlyMap<number, string>,
	settledTurn: number,
): ReadonlyMap<number, string> =>
	anySettled(errors.keys(), settledTurn)
		? new Map(Array.from(errors).filter(([turn]) => turn > settledTurn))
		: errors

export const extractSubmittedMessageReceipt = (
	data: ReadonlyArray<unknown>,
): SubmittedMessageReceipt | undefined => {
	const first = data[0]
	if (typeof first !== "object" || first === null) {
		return undefined
	}
	if (!("type" in first) || first.type !== "user.message") {
		return undefined
	}
	const turn = "turn" in first ? first.turn : undefined
	if (typeof turn !== "number" || !Number.isInteger(turn) || turn < 1) {
		return undefined
	}
	const id = "id" in first && typeof first.id === "string" ? { id: first.id } : {}
	if (!("queued" in first)) {
		return { ...id, turn, queued: undefined }
	}
	return typeof first.queued === "boolean" ? { ...id, turn, queued: first.queued } : undefined
}

export const hasInterruptReceipt = (data: ReadonlyArray<unknown>): boolean => {
	const first = data[0]
	return (
		typeof first === "object" &&
		first !== null &&
		"type" in first &&
		first.type === "user.interrupt"
	)
}

export const beginMessageSend = (state: ConnectState): readonly [SendSnapshot, ConnectState] => [
	{
		liveStatus: state.liveStatus,
		liveTurn: state.liveTurn,
		liveStateVersion: state.liveStateVersion,
	},
	state.trackPipedTurns ? { ...state, sendInFlight: true } : state,
]

export const cancelMessageSend = (state: ConnectState): ConnectState =>
	state.trackPipedTurns
		? {
				...state,
				sendInFlight: false,
				movedMessages: new Map(),
				pendingTurnErrors: pruneSettledErrors(state.pendingTurnErrors, settledTurnOf(state)),
			}
		: state

/** Waits for a message sent here where it went: in the turn it was handed to or waits for, or nowhere when it was taken back or dropped. */
const moveMessage = (
	state: ConnectState,
	id: string,
	to: number | null,
	why = "its message was taken back before it ran.",
): ConnectState => {
	const from = state.messageTurns.get(id)
	if (from === undefined) {
		return state.sendInFlight
			? { ...state, movedMessages: new Map(state.movedMessages).set(id, to) }
			: state
	}
	const messageTurns = new Map(state.messageTurns)
	const unsettledSubmittedTurns = new Set(state.unsettledSubmittedTurns)
	const unsettledQueuedTurns = new Set(state.unsettledQueuedTurns)
	messageTurns.delete(id)
	if (!Array.from(messageTurns.values()).includes(from)) {
		unsettledSubmittedTurns.delete(from)
		unsettledQueuedTurns.delete(from)
	}
	if (to !== null) {
		messageTurns.set(id, to)
		if (to > settledTurnOf(state)) {
			unsettledSubmittedTurns.add(to)
		}
		if (to > observedTurnOf(state)) {
			unsettledQueuedTurns.add(to)
		}
	}
	return {
		...state,
		messageTurns,
		unsettledSubmittedTurns,
		unsettledQueuedTurns,
		targetTurn: Math.max(0, ...messageTurns.values()),
		firstSubmittedTurnFailure:
			to === null
				? recordFirstFailure(state.firstSubmittedTurnFailure, from, why)
				: state.firstSubmittedTurnFailure,
	}
}

export const applyMessageReceipt = (
	state: ConnectState,
	sendSnapshot: SendSnapshot,
	receipt: SubmittedMessageReceipt,
): ConnectState => {
	const { turn, queued } = receipt
	const initiatedFromIdle =
		queued !== undefined
			? !queued
			: sendSnapshot.liveStatus === "idle" && turn === sendSnapshot.liveTurn + 1
	const startedNow =
		state.liveStatus !== "terminated" &&
		(queued === false
			? state.liveTurn < turn
			: initiatedFromIdle &&
				state.liveStateVersion === sendSnapshot.liveStateVersion &&
				state.liveStatus === "idle")
	const predecessorRunning =
		!startedNow &&
		state.liveStatus !== "terminated" &&
		!initiatedFromIdle &&
		turn >= 2 &&
		state.liveTurn < turn - 1
	const liveChanged = startedNow || predecessorRunning
	const nextLiveStatus = liveChanged ? ("running" as const) : state.liveStatus
	const nextLiveTurn = startedNow ? turn : predecessorRunning ? turn - 1 : state.liveTurn
	const nextLiveStateVersion = liveChanged ? state.liveStateVersion + 1 : state.liveStateVersion

	if (!state.trackPipedTurns) {
		return liveChanged
			? {
					...state,
					liveStatus: nextLiveStatus,
					liveTurn: nextLiveTurn,
					liveStateVersion: nextLiveStateVersion,
				}
			: state
	}

	const preRecordedError = state.pendingTurnErrors.get(turn)
	const firstSubmittedTurnFailure =
		preRecordedError !== undefined
			? recordFirstFailure(state.firstSubmittedTurnFailure, turn, preRecordedError)
			: state.firstSubmittedTurnFailure
	let unsettledSubmittedTurns = state.unsettledSubmittedTurns
	if (turn > settledTurnOf(state) && !unsettledSubmittedTurns.has(turn)) {
		const nextSubmitted = new Set(unsettledSubmittedTurns)
		nextSubmitted.add(turn)
		unsettledSubmittedTurns = nextSubmitted
	}
	let unsettledQueuedTurns = state.unsettledQueuedTurns
	if (!initiatedFromIdle && turn > settledTurnOf(state)) {
		if (!unsettledQueuedTurns.has(turn)) {
			const nextQueued = new Set(unsettledQueuedTurns)
			nextQueued.add(turn)
			unsettledQueuedTurns = nextQueued
		}
	} else if (initiatedFromIdle && unsettledQueuedTurns.has(turn)) {
		const nextQueued = new Set(unsettledQueuedTurns)
		nextQueued.delete(turn)
		unsettledQueuedTurns = nextQueued
	}
	const received: ConnectState = {
		...state,
		targetTurn: Math.max(state.targetTurn, turn),
		messageTurns:
			receipt.id === undefined
				? state.messageTurns
				: new Map(state.messageTurns).set(receipt.id, turn),
		movedMessages: new Map(),
		unsettledSubmittedTurns,
		unsettledQueuedTurns,
		firstSubmittedTurnFailure,
		pendingTurnErrors: pruneSettledErrors(state.pendingTurnErrors, settledTurnOf(state)),
		sendInFlight: false,
		liveStatus: nextLiveStatus,
		liveTurn: nextLiveTurn,
		liveStateVersion: nextLiveStateVersion,
	}
	const moved = receipt.id === undefined ? undefined : state.movedMessages.get(receipt.id)
	return receipt.id === undefined || moved === undefined
		? received
		: moveMessage(received, receipt.id, moved)
}

export const applySessionEvent = (
	state: ConnectState,
	event: ConnectSessionEvent,
): EventTransitionResult => {
	if (event.seq !== undefined && event.seq <= state.lastProcessedSeq) {
		return { state, duplicate: true, shouldWakeWaiter: false }
	}
	const seen: ConnectState = {
		...state,
		lastProcessedSeq: event.seq ?? state.lastProcessedSeq,
		calls: foldSessionEvent(state.calls, event),
	}

	switch (event.type) {
		case "session.status_running": {
			const nextObserved = event.turn
			const baseState = seen
			const reachedLive =
				nextObserved > baseState.liveTurn ||
				(nextObserved === baseState.liveTurn && pausedTurnOf(state) === nextObserved)
			const next: ConnectState = {
				...baseState,
				liveStatus: reachedLive ? "running" : baseState.liveStatus,
				liveTurn: reachedLive ? nextObserved : baseState.liveTurn,
				liveStateVersion: reachedLive ? baseState.liveStateVersion + 1 : baseState.liveStateVersion,
			}
			const shouldWakeWaiter =
				next.trackPipedTurns &&
				next.targetTurn > 0 &&
				observedTurnOf(next) >= next.targetTurn &&
				next.unsettledQueuedTurns.has(next.targetTurn)
			return { state: next, duplicate: false, shouldWakeWaiter }
		}
		case "session.error": {
			const baseState = seen
			if (!baseState.trackPipedTurns || event.error.retry_status.type === "retrying") {
				return { state: baseState, duplicate: false, shouldWakeWaiter: false }
			}
			if (event.error.type === ERROR_CODES.admissionTimeout) {
				const next = droppedMessages(event.error.message).reduce(
					(moved, id) =>
						moveMessage(
							moved,
							id,
							null,
							"its message waited too long for a running slot and was dropped.",
						),
					baseState,
				)
				return {
					state: next,
					duplicate: false,
					shouldWakeWaiter:
						next.targetTurn !== baseState.targetTurn && settledTurnOf(next) >= next.targetTurn,
				}
			}
			return {
				state: {
					...baseState,
					latestTurnError: {
						turn: observedTurnOf(baseState),
						message: `${event.error.type}: ${event.error.message}`,
						retryStatus: event.error.retry_status.type,
					},
				},
				duplicate: false,
				shouldWakeWaiter: false,
			}
		}
		case "session.status_idle": {
			const stopReason = event.stop_reason.type
			const turn = event.turn
			const baseState = seen
			const nextSettledTurn = settledTurnOf(baseState)
			const reachedLiveIdle =
				turn > baseState.liveTurn ||
				(turn === baseState.liveTurn && baseState.liveStatus === "running")

			if (stopReason === "requires_action") {
				const next: ConnectState = {
					...baseState,
					liveStatus: turn >= baseState.liveTurn ? "idle" : baseState.liveStatus,
					liveTurn: Math.max(baseState.liveTurn, turn),
					liveStateVersion: reachedLiveIdle
						? baseState.liveStateVersion + 1
						: baseState.liveStateVersion,
				}
				return {
					state: next,
					duplicate: false,
					shouldWakeWaiter: next.trackPipedTurns && next.targetTurn > 0 && turn <= next.targetTurn,
				}
			}

			if (!baseState.trackPipedTurns) {
				return {
					state: {
						...baseState,
						liveStatus: turn >= baseState.liveTurn ? "idle" : baseState.liveStatus,
						liveTurn: Math.max(baseState.liveTurn, turn),
						liveStateVersion: reachedLiveIdle
							? baseState.liveStateVersion + 1
							: baseState.liveStateVersion,
					},
					duplicate: false,
					shouldWakeWaiter: false,
				}
			}

			let firstSubmittedTurnFailure = baseState.firstSubmittedTurnFailure
			let pendingTurnErrors = baseState.pendingTurnErrors
			if (stopReason === "retries_exhausted") {
				const turnError =
					(baseState.latestTurnError?.turn === turn
						? baseState.latestTurnError.message
						: undefined) ?? "Model retries exhausted."
				if (baseState.unsettledSubmittedTurns.has(turn)) {
					firstSubmittedTurnFailure = recordFirstFailure(firstSubmittedTurnFailure, turn, turnError)
				} else if (baseState.sendInFlight) {
					const nextPending = new Map(pendingTurnErrors)
					nextPending.set(turn, turnError)
					pendingTurnErrors = nextPending
				}
			}
			if (!baseState.sendInFlight) {
				pendingTurnErrors = pruneSettledErrors(pendingTurnErrors, nextSettledTurn)
			}

			const next: ConnectState = {
				...baseState,
				liveStatus: turn >= baseState.liveTurn ? "idle" : baseState.liveStatus,
				liveTurn: Math.max(baseState.liveTurn, turn),
				liveStateVersion: reachedLiveIdle
					? baseState.liveStateVersion + 1
					: baseState.liveStateVersion,
				unsettledSubmittedTurns: pruneSettledTurns(
					baseState.unsettledSubmittedTurns,
					nextSettledTurn,
				),
				unsettledQueuedTurns: pruneSettledTurns(baseState.unsettledQueuedTurns, nextSettledTurn),
				firstSubmittedTurnFailure,
				pendingTurnErrors,
				latestTurnError:
					baseState.latestTurnError?.turn === turn ? undefined : baseState.latestTurnError,
			}
			const shouldWakeWaiter =
				(next.targetTurn > 0 && settledTurnOf(next) >= next.targetTurn) ||
				(next.unsettledQueuedTurns.has(next.targetTurn) &&
					settledTurnOf(next) === next.targetTurn - 1 &&
					stopReason !== undefined &&
					!startsQueuedTurn(stopReason))
			return { state: next, duplicate: false, shouldWakeWaiter }
		}
		case "user.message_steered":
		case "user.message_requeued":
		case "user.message_cancelled": {
			if (!seen.trackPipedTurns) {
				return { state: seen, duplicate: false, shouldWakeWaiter: false }
			}
			const next =
				event.type === "user.message_steered"
					? moveMessage(seen, event.steered_event_id, event.turn)
					: event.type === "user.message_requeued"
						? moveMessage(seen, event.requeued_event_id, event.turn)
						: moveMessage(seen, event.cancelled_event_id, null)
			return {
				state: next,
				duplicate: false,
				shouldWakeWaiter:
					next.targetTurn !== seen.targetTurn && settledTurnOf(next) >= next.targetTurn,
			}
		}
		case "session.status_terminated":
		case "session.archived": {
			const baseState = seen
			if (!baseState.trackPipedTurns) {
				return {
					state: {
						...baseState,
						liveStatus: "terminated",
						liveStateVersion: baseState.liveStateVersion + 1,
					},
					duplicate: false,
					shouldWakeWaiter: false,
				}
			}
			let firstSubmittedTurnFailure = baseState.firstSubmittedTurnFailure
			let pendingTurnErrors = baseState.pendingTurnErrors
			if (
				event.type === "session.status_terminated" &&
				observedTurnOf(baseState) > settledTurnOf(baseState) &&
				baseState.latestTurnError?.turn === observedTurnOf(baseState) &&
				baseState.latestTurnError.retryStatus === "terminal"
			) {
				const turn = observedTurnOf(baseState)
				const turnError = baseState.latestTurnError.message
				if (baseState.unsettledSubmittedTurns.has(turn)) {
					firstSubmittedTurnFailure = recordFirstFailure(firstSubmittedTurnFailure, turn, turnError)
				} else if (baseState.sendInFlight) {
					const nextPending = new Map(pendingTurnErrors)
					nextPending.set(turn, turnError)
					pendingTurnErrors = nextPending
				}
			}
			return {
				state: {
					...baseState,
					liveStatus: "terminated",
					liveStateVersion: baseState.liveStateVersion + 1,
					firstSubmittedTurnFailure,
					pendingTurnErrors,
				},
				duplicate: false,
				shouldWakeWaiter: false,
			}
		}
		default:
			return {
				state: seen,
				duplicate: false,
				shouldWakeWaiter: false,
			}
	}
}

export const markSessionEnded = (state: ConnectState): ConnectState =>
	state.ended ? state : { ...state, ended: true }

export const shouldInterruptOnCtrlC = (
	state: ConnectState,
	interruptedLiveTurn: number | undefined,
): boolean =>
	(state.liveStatus === "running" || pausedTurnOf(state) === state.liveTurn) &&
	interruptedLiveTurn !== state.liveTurn

/** Whether an interrupt sent now has a turn to stop, as far as this connection has seen. */
export const hasTurnToInterrupt = (state: ConnectState): boolean =>
	shouldInterruptOnCtrlC(state, undefined) ||
	state.sendInFlight ||
	state.unsettledSubmittedTurns.size > 0

export const evaluatePipedSettlement = (state: ConnectState): PipedSettlementAction => {
	if (state.ended) {
		return "ended"
	}
	if (state.targetTurn > 0 && settledTurnOf(state) >= state.targetTurn) {
		return "settled"
	}
	const pause = awaitingActionOf(state)
	if (
		pause !== undefined &&
		pause.toolUseIds.length > 0 &&
		state.targetTurn > 0 &&
		pause.turn <= state.targetTurn
	) {
		return "awaiting_action"
	}
	const stopReason = state.calls.settled.stopReason
	if (
		statusOf(state) === "idle" &&
		state.unsettledQueuedTurns.has(state.targetTurn) &&
		settledTurnOf(state) === state.targetTurn - 1 &&
		observedTurnOf(state) < state.targetTurn &&
		stopReason !== undefined &&
		!startsQueuedTurn(stopReason)
	) {
		return "check_halted_queue"
	}
	return "wait"
}

export const evaluateHaltedQueueSnapshot = (
	checkedState: ConnectState,
	refreshedState: ConnectState,
	snapshot: SessionSnapshotSummary,
	retriesExhausted: boolean,
): HaltedQueueSnapshotDecision => {
	if (
		refreshedState.ended ||
		observedTurnOf(refreshedState) >= checkedState.targetTurn ||
		settledTurnOf(refreshedState) >= checkedState.targetTurn ||
		!refreshedState.unsettledQueuedTurns.has(checkedState.targetTurn)
	) {
		return { action: "continue_waiting" }
	}
	if (snapshot.turn >= checkedState.targetTurn) {
		return { action: "continue_waiting" }
	}
	const haltedMessage = `Queued turn ${checkedState.targetTurn} did not start because turn ${settledTurnOf(checkedState)} stopped with ${checkedState.calls.settled.stopReason}.`
	if (snapshot.status !== "running") {
		return { action: "fail", message: haltedMessage }
	}
	if (retriesExhausted) {
		return {
			action: "unconfirmed",
			message: `Could not confirm whether queued turn ${checkedState.targetTurn} started. Reconnect to check its progress.`,
		}
	}
	return { action: "retry_snapshot" }
}

export const describeAwaitedAction = (pause: AwaitingAction): string => {
	const calls =
		pause.toolUseIds.length === 0
			? "tool calls"
			: `${pause.toolUseIds.length === 1 ? "tool call" : "tool calls"} ${pause.toolUseIds.join(", ")}`
	const resume = pause.seq === undefined ? "reconnect" : `reconnect with --after ${pause.seq}`
	return `Turn ${pause.turn} waits on ${calls}. Answer ${pause.toolUseIds.length === 1 ? "it" : "each"}, then ${resume} to read the reply.`
}

export const resolveStreamEndedError = (state: ConnectState): string | undefined => {
	const action = evaluatePipedSettlement(state)
	if (action === "ended" || action === "settled") {
		return undefined
	}
	return state.targetTurn > 0
		? `Event stream ended before turn ${state.targetTurn} completed.`
		: "Event stream ended unexpectedly."
}

export const resolveFinalPipedError = (state: ConnectState): string | undefined => {
	let lowestUnsettled: number | undefined
	for (const turn of state.unsettledSubmittedTurns) {
		if (lowestUnsettled === undefined || turn < lowestUnsettled) {
			lowestUnsettled = turn
		}
	}
	if (
		state.firstSubmittedTurnFailure !== undefined &&
		(lowestUnsettled === undefined || state.firstSubmittedTurnFailure.turn <= lowestUnsettled)
	) {
		return `Turn ${state.firstSubmittedTurnFailure.turn} failed: ${state.firstSubmittedTurnFailure.message}`
	}
	if (lowestUnsettled !== undefined) {
		return state.ended
			? `Session terminated before turn ${lowestUnsettled} completed.`
			: `Turn ${lowestUnsettled} did not complete.`
	}
	return undefined
}
