import * as Domain from "@alchemy.run/domain"
import { PendingToolAnswersChanged, TurnContinued } from "./PauseTurn.command.ts"
import {
	decodeToolResult,
	InvalidToolResultContent,
	isToolResultJson,
	ReturnCustomToolResult,
	toolResultText,
	UserCustomToolResult,
} from "./ReturnCustomToolResult.command.ts"
import { SessionStatusRunning } from "./SendUserMessage.command.ts"
import { Session, sessionWasAdmitted } from "./Session.aggregate.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import { removeToolUseId } from "./SessionTypes.ts"
import { ToolConfirmation, ToolResultReturned } from "./ToolConfirmation.aggregate.ts"
import { ToolConfirmationNotPending } from "./ToolConfirmationNotPending.rejection.ts"

export class ReturnCustomToolResultDecision extends Domain.Decision(ReturnCustomToolResult, {
	reads: { call: ToolConfirmation, session: Session },
	keyOf: (cmd) => ({ call: cmd.confirmation_id, session: cmd.session_id }),
	decide: ({ call, session }, cmd, { now }) => {
		const state = session.state
		if (!sessionWasAdmitted(state)) {
			return new SessionNotFound({ session_id: session.id })
		}
		if (state._tag === "Terminated") {
			return new SessionTerminated({ session_id: session.id })
		}
		if (
			state._tag !== "Running" ||
			call.state.status !== "pending" ||
			call.state.awaits !== "result" ||
			call.state.session_id !== session.id ||
			call.state.tool_use_id !== cmd.custom_tool_use_id ||
			call.state.turn !== state.turn
		) {
			return new ToolConfirmationNotPending({
				session_id: session.id,
				tool_use_id: cmd.custom_tool_use_id,
			})
		}
		const json = cmd.content_json
		if (
			json === undefined
				? cmd.content === undefined && cmd.text === undefined
				: !isToolResultJson(json)
		) {
			return new InvalidToolResultContent({ session_id: session.id })
		}
		const content =
			json === undefined
				? (cmd.content ?? [{ type: "text" as const, text: cmd.text ?? "" }])
				: decodeToolResult(json)
		const returned = [
			call.record(
				new ToolResultReturned({
					text: json === undefined && cmd.text !== undefined ? cmd.text : toolResultText(content),
					is_error: cmd.is_error,
				}),
			),
			session.record(
				new UserCustomToolResult({
					processed_at: now,
					custom_tool_use_id: cmd.custom_tool_use_id,
					content,
					...(cmd.is_error ? { is_error: true } : {}),
				}),
			),
		]
		if (state.paused && state.awaiting_calls > 1) {
			return [
				...returned,
				session.record(
					new PendingToolAnswersChanged({
						turn: state.turn,
						event_ids: removeToolUseId(state.awaiting_ids, cmd.custom_tool_use_id),
					}),
				),
			]
		}
		return state.paused && state.awaiting_calls === 1
			? [
					...returned,
					session.record(new SessionStatusRunning({ turn: state.turn })),
					session.record(
						new TurnContinued({ turn: state.turn, segment: state.model_requests_started + 1 }),
					),
				]
			: returned
	},
	transitions: {
		APartialAnswerReportsOnlyTheOutstandingCalls: ({ before, after, events }) => {
			const refreshed = events.find((event) => event._tag === "turn.pending_tool_answers_changed")
			if (
				before.session._tag !== "Running" ||
				!before.session.paused ||
				before.session.awaiting_calls <= 1
			) {
				return refreshed === undefined
			}
			return (
				refreshed !== undefined &&
				after.session._tag === "Running" &&
				after.session.paused &&
				refreshed.turn === after.session.turn &&
				refreshed.event_ids === after.session.awaiting_ids
			)
		},
		AResultMatchesItsSessionAndCall: ({ before, command }) =>
			before.call.session_id === command.session_id &&
			before.call.tool_use_id === command.custom_tool_use_id,
		OnlyAPendingCallOfTheRunningTurnGetsAResult: ({ before, after }) =>
			before.call.status === "pending" &&
			before.call.awaits === "result" &&
			before.session._tag === "Running" &&
			before.call.turn === before.session.turn &&
			after.call.status === "returned",
		AResultKeepsTheTurn: ({ before, after }) =>
			before.session._tag !== "Running" ||
			(after.session._tag === "Running" && after.session.turn === before.session.turn),
	},
}) {}
