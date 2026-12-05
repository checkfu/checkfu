import { sameSessionRuntime } from "./Session/SessionRuntime.ts"
import { SendSystemMessageDecision } from "./Session/SendSystemMessage.decision.ts"
import { SystemContext } from "./Session/SystemContext.aggregate.ts"
import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import { ConfirmToolDecision } from "./Session/ConfirmTool.decision.ts"
import { EnsureTurnStopped, EnsureTurnStoppedLive } from "./Session/EnsureTurnStopped.policy.ts"
import { SaveSessionOutputs, SaveSessionOutputsLive } from "./Session/SaveSessionOutputs.policy.ts"
import { PublishMcpToolResultDecision } from "./Session/PublishMcpToolResult.decision.ts"
import { RequestToolActionDecision } from "./Session/RequestToolAction.decision.ts"
import { ReturnCustomToolResultDecision } from "./Session/ReturnCustomToolResult.decision.ts"
import { RunTurn, RunTurnLive } from "./Session/RunTurn.saga.ts"
import { DeleteSession } from "./Session/DeleteSession.rewrite.ts"
import { Session, sessionWasAdmitted } from "./Session/Session.aggregate.ts"
import { MAX_SESSION_INITIAL_EVENTS } from "./Session/SessionTypes.ts"
import { SessionTurnCompletion } from "./Session/SessionTurnCompletion.view.ts"
import { SessionView } from "./Session/SessionView.view.ts"
import { StartTurn, StartTurnLive } from "./Session/StartTurn.policy.ts"
import { ToolConfirmation } from "./Session/ToolConfirmation.aggregate.ts"
import { TurnInput } from "./Session/TurnInput.view.ts"

const settledTurnOf = (event: Domain.Aggregate.EventOf<typeof Session>) => {
	if (event._tag === "session.status_idle" && event.stop_reason.type !== "requires_action") {
		return event.turn
	}
	return event._tag === "session.status_terminated" ? event.running_turn : null
}

export class Sessions extends Domain.Model("Sessions", {
	aggregates: [Session, ToolConfirmation, SystemContext],
	decisions: [
		RequestToolActionDecision,
		PublishMcpToolResultDecision,
		ConfirmToolDecision,
		ReturnCustomToolResultDecision,
		SendSystemMessageDecision,
	],
	views: [SessionView, SessionTurnCompletion, TurnInput],
	policies: [StartTurn, EnsureTurnStopped, SaveSessionOutputs],
	sagas: [RunTurn],
	rewrites: [DeleteSession],
	invariants: {
		TurnCompletionMatchesTerminalEvents: (m) =>
			m.Session.every((session) =>
				session.events.every((event) => {
					const turn = settledTurnOf(event)
					return (
						turn === null ||
						m.SessionTurnCompletion.some(
							(completion) => completion.id === `${session.id}:${turn}` && !!completion.state,
						)
					)
				}),
			) &&
			m.SessionTurnCompletion.every(
				(completion) =>
					!completion.state ||
					m.Session.some((session) =>
						session.events.some((event) => {
							const turn = settledTurnOf(event)
							return turn !== null && completion.id === `${session.id}:${turn}`
						}),
					),
			),
		SessionViewMatchesSession: (m) =>
			[
				m.Session.every((s) => {
					const view = m.SessionView.find((v) => v.id === s.id)
					if (!sessionWasAdmitted(s.state)) {
						return view === undefined
					}
					if (
						view === undefined ||
						view.state.requires_action !== (s.state._tag === "Running" && s.state.paused)
					) {
						return false
					}
					if (s.state._tag === "Idle") {
						return [
							view.state.id === s.id,
							view.state.status === "idle",
							view.state.turn === s.state.turn,
							sameSessionRuntime(view.state.runtime, s.state.runtime),
							!view.state.archived_at,
						].every((ok) => ok)
					}
					if (s.state._tag === "Running") {
						return [
							view.state.id === s.id,
							view.state.status === (s.state.paused ? "idle" : "running"),
							view.state.turn === s.state.turn,
							sameSessionRuntime(view.state.runtime, s.state.runtime),
							!view.state.archived_at,
						].every((ok) => ok)
					}
					return [
						view.state.id === s.id,
						view.state.status === "terminated",
						!!view.state.archived_at === s.state.archived,
					].every((ok) => ok)
				}),
				m.SessionView.every((v) =>
					m.Session.some((s) => [s.id === v.id, sessionWasAdmitted(s.state)].every((ok) => ok)),
				),
			].every((ok) => ok),
		TurnInputMatchesSession: (m) =>
			[
				m.Session.every((s) => {
					const view = m.TurnInput.find((v) => v.id === s.id)
					const sessionView = m.SessionView.find((v) => v.id === s.id)
					if (!sessionWasAdmitted(s.state)) {
						return view === undefined
					}
					if (view === undefined || sessionView === undefined) {
						return false
					}
					const common = [
						view.state.agent_id === sessionView.state.agent_id,
						view.state.agent_version === sessionView.state.agent_version,
						view.state.environment_id === sessionView.state.environment_id,
						view.state.turn === sessionView.state.turn,
					]
					if (s.state._tag === "Idle") {
						return [
							...common,
							view.state.turn === s.state.turn,
							view.state.input.length === 0,
							s.state.initial_messages_remaining === undefined
								? view.state.unsent.length <= 8
								: view.state.unsent.length + s.state.initial_messages_remaining <=
									MAX_SESSION_INITIAL_EVENTS,
						].every((ok) => ok)
					}
					if (s.state._tag === "Running") {
						return [
							...common,
							view.state.turn === s.state.turn,
							sameSessionRuntime(view.state.runtime, s.state.runtime),
							view.state.input.length >= 1,
							view.state.unsent.length === s.state.pending_user_messages,
						].every((ok) => ok)
					}
					return [...common, view.state.input.length === 0, view.state.unsent.length === 0].every(
						(ok) => ok,
					)
				}),
				m.TurnInput.every((v) =>
					m.Session.some((s) => [s.id === v.id, sessionWasAdmitted(s.state)].every((ok) => ok)),
				),
			].every((ok) => ok),
	},
	sometimes: {
		ASessionCompletesATurn: (m) =>
			m.Session.some((s) => s.state._tag === "Idle" && s.state.turn >= 1),
		ASessionGetsAReply: (m) => m.TurnInput.some((view) => view.state.last_reply_turn >= 1),
		ASessionTerminates: (m) => m.Session.some((s) => s.state._tag === "Terminated"),
		ASessionIsArchived: (m) =>
			m.Session.some((s) => s.state._tag === "Terminated" && s.state.archived),
	},
	eventually: {
		EveryTurnSettles: (m) => m.Session.every((s) => s.state._tag !== "Running" || s.state.paused),
	},
}) {}

export class SessionsApi extends Domain.Api("SessionsApi", {
	model: Sessions,
	commands: [
		"CreateSession",
		"SendUserMessage",
		"SelectSessionRuntime",
		"UpdateSession",
		"SendUserInterrupt",
		"ConfirmTool",
		"ReturnCustomToolResult",
		"ArchiveSession",
	],
	views: ["SessionView"],
}) {}

export const SessionsHandlersLive = Layer.mergeAll(
	StartTurnLive,
	EnsureTurnStoppedLive,
	SaveSessionOutputsLive,
	RunTurnLive,
)
