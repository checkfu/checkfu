import * as Domain from "@alchemy.run/domain"
import type * as Policy from "@alchemy.run/domain/Policy"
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
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { ExecuteAutomationRun } from "./ExecuteAutomationRun.saga.ts"

export class SignalAutomationAgent extends Domain.Policy("SignalAutomationAgent", {
	from: Session,
	on: [SessionStatusIdle, SessionStatusTerminated, PendingToolAnswersChanged],
}) {}

const REPLY_PAGE_SIZE = 32

const findCommittedReply = Effect.fnUntraced(function* (
	sessions: typeof SessionView.Service,
	{ source, envelope }: Pick<Policy.TriggerOf<typeof SignalAutomationAgent>, "source" | "envelope">,
	turn: number,
	before?: number,
) {
	let after = before
	let completionSeen = false
	for (;;) {
		// A bound on filtered results can still scan the whole transcript. Page the raw entries
		// so a completed Session with later activity never requires an unbounded storage read.
		const page = yield* sessions.list(source, {
			order: "desc",
			take: REPLY_PAGE_SIZE,
			...(after === undefined ? {} : { after }),
		})
		for (const entry of page.entries) {
			const sameCommand = entry.envelope.commandId === envelope.commandId
			if (!completionSeen) {
				completionSeen =
					sameCommand && entry.event._tag === "session.status_idle" && entry.event.turn === turn
			} else if (!sameCommand) {
				return ""
			} else if (entry.event._tag === "agent.message") {
				return entry.event.content
					.map((part) => part.text)
					.join("\n")
					.slice(0, MAX_MESSAGE_TEXT_LENGTH)
			}
		}
		if (page.cursor === null) {
			return completionSeen ? "" : undefined
		}
		after = page.cursor
	}
})

export const SignalAutomationAgentLive = SignalAutomationAgent.toLayer(
	Effect.gen(function* () {
		const executions = yield* ExecuteAutomationRun
		const controls = yield* AutomationRunControl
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
			if (link === undefined) {
				return
			}
			const executionId = link.branch_id ?? link.run_id
			const run = yield* controls.get(executionId)
			const delegation = run.delegation
			if (
				run.stop !== undefined ||
				run.cancellation_requested === true ||
				delegation?.type !== "agent" ||
				delegation.session_id !== source.id ||
				delegation.turn !== turn
			) {
				return
			}
			const execution = executions.get(executionId)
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
			const trigger = { source, envelope }
			// SessionView emits at most one entry per source event. The source sequence
			// bounds where the completion can appear, even if later turns have settled.
			const reply =
				(yield* findCommittedReply(sessions, trigger, turn, envelope.seq + 1)) ??
				(yield* findCommittedReply(sessions, trigger, turn))
			if (reply === undefined) {
				return yield* Effect.die(
					new Error(
						`The transcript for Session ${source.id} is missing its turn ${turn} completion.`,
					),
				)
			}
			yield* execution.signal(signal, { exit: "done", output: reply })
		})
	}),
)
