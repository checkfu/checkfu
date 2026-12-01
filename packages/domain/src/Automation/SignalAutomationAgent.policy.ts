import * as Domain from "@alchemy.run/domain"
import { MAX_WORKFLOW_AGENT_OUTPUT_LENGTH } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { SessionStatusTerminated } from "../Session/ArchiveSession.command.ts"
import { SessionStatusIdle } from "../Session/CommitModelReply.command.ts"
import { SessionView } from "../Session/SessionView.view.ts"
import { automationAgentSignal } from "./AutomationRunActivities.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"

export class SignalAutomationAgent extends Domain.Policy("SignalAutomationAgent", {
	from: SessionView,
	on: [SessionStatusIdle, SessionStatusTerminated],
}) {}

export const SignalAutomationAgentLive = SignalAutomationAgent.toLayer(
	Effect.gen(function* () {
		const executions = yield* ExecuteAutomationRun
		const sessions = yield* SessionView
		return Effect.fn(function* ({ source, state, event, envelope }) {
			const link = state?.automation_run
			if (link === undefined || !source.id.endsWith(`_${link.node}`)) {
				return
			}
			const turn = event._tag === "session.status_idle" ? event.turn : event.running_turn
			if (turn !== 1) {
				return
			}
			const stop = event._tag === "session.status_idle" ? event.stop_reason.type : "terminated"
			const {
				entries: [message],
			} = yield* sessions.list(source, {
				where: { _tag: "agent.message" },
				order: "desc",
				after: envelope.seq,
				take: 1,
			})
			const text =
				message?.event._tag === "agent.message"
					? message.event.content
							.map((part) => part.text)
							.join("\n")
							.slice(0, MAX_WORKFLOW_AGENT_OUTPUT_LENGTH)
					: ""
			yield* executions.get(link.run_id).signal(
				automationAgentSignal(source.id),
				stop === "end_turn"
					? { exit: "done", output: text }
					: stop === "requires_action"
						? { exit: "needs_action", output: text }
						: {
								exit: "error",
								error: {
									type: "workflow_agent_error",
									message: `The agent stopped with ${stop}.`,
								},
							},
			)
		})
	}),
)
