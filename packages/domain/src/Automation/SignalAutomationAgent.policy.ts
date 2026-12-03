import * as Domain from "@alchemy.run/domain"
import { MAX_AUTOMATION_CRITERIA_ATTEMPTS } from "@checkfu/sdk/Schemas"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { SessionStatusTerminated } from "../Session/ArchiveSession.command.ts"
import { SessionStatusIdle } from "../Session/CommitModelReply.command.ts"
import { PendingToolAnswersChanged } from "../Session/PauseTurn.command.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { SessionView } from "../Session/SessionView.view.ts"
import { automationAgentSignal } from "./AutomationRunActivities.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"

export class SignalAutomationAgent extends Domain.Policy("SignalAutomationAgent", {
	from: Session,
	on: [SessionStatusIdle, SessionStatusTerminated, PendingToolAnswersChanged],
}) {}

export const SignalAutomationAgentLive = SignalAutomationAgent.toLayer(
	Effect.gen(function* () {
		const executions = yield* ExecuteAutomationRun
		const sessions = yield* SessionView
		return Effect.fn(function* ({ source, event, envelope }) {
			const turn = event._tag === "session.status_terminated" ? event.running_turn : event.turn
			if (turn === null || turn > MAX_AUTOMATION_CRITERIA_ATTEMPTS) {
				return
			}
			const state = yield* Effect.orDie(
				sessions.get(source, { atLeast: { stream: envelope.stream, version: envelope.seq } }),
			)
			const link = Option.getOrUndefined(state)?.automation_run
			if (link === undefined || !source.id.endsWith(`_${link.node}`)) {
				return
			}
			const execution = executions.get(link.run_id)
			const signal = automationAgentSignal(source.id, turn)
			const stop =
				event._tag === "session.status_idle"
					? event.stop_reason.type
					: event._tag === "turn.pending_tool_answers_changed"
						? "requires_action"
						: "terminated"
			if (stop === "requires_action") {
				// A paused turn hasn't committed a reply of its own.
				return yield* execution.signal(signal, { exit: "needs_action", output: "" })
			}
			if (stop !== "end_turn") {
				return yield* execution.signal(signal, {
					exit: "error",
					error: {
						type: "workflow_agent_error",
						message: `The agent stopped with ${stop}.`,
					},
				})
			}
			// The transcript has its own cursor. Find the completion emitted by this commit
			// before reading the reply so a later turn cannot change the signal's output.
			let after: number | undefined
			let completion: number
			for (;;) {
				const page = yield* sessions.list(source, {
					where: { _tag: "session.status_idle", turn },
					order: "desc",
					...(after === undefined ? {} : { after }),
				})
				const match = page.entries.find((entry) => entry.envelope.commandId === envelope.commandId)
				if (match !== undefined) {
					completion = match.envelope.seq
					break
				}
				if (page.cursor === null) {
					return yield* Effect.die(
						new Error(
							`The transcript for Session ${source.id} is missing its turn ${turn} completion.`,
						),
					)
				}
				after = page.cursor
			}
			const {
				entries: [message],
			} = yield* sessions.list(source, {
				where: { _tag: "agent.message" },
				order: "desc",
				after: completion,
				take: 1,
			})
			const text =
				message?.event._tag === "agent.message" && message.envelope.commandId === envelope.commandId
					? message.event.content
							.map((part) => part.text)
							.join("\n")
							.slice(0, MAX_MESSAGE_TEXT_LENGTH)
					: ""
			yield* execution.signal(signal, { exit: "done", output: text })
		})
	}),
)
