import * as Domain from "@alchemy.run/domain"
import type * as Policy from "@alchemy.run/domain/Policy"
import * as Effect from "effect/Effect"
import { BoundedAgentId, BoundedEnvironmentId } from "../Session/AdmitSession.command.ts"
import { messageContent } from "../Session/SendUserMessage.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationView } from "./AutomationView.view.ts"
import { OpenAutomationSession } from "./OpenAutomationSession.command.ts"
import { OpenAutomationSessionDecision } from "./OpenAutomationSession.decision.ts"
import { RecordAutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { RecordAutomationRunStarted } from "./RecordAutomationRunStarted.command.ts"
import { SessionInputs } from "./SessionInputs.external.ts"
import { AutomationFired } from "./RunAutomation.command.ts"

export const AGENT_UNAVAILABLE = "agent_unavailable"
export const ENVIRONMENT_UNAVAILABLE = "environment_unavailable"
export const SESSION_CONFLICT = "session_conflict"
export const RESOURCE_UNAVAILABLE = "resource_unavailable"

export const AGENT_UNAVAILABLE_MESSAGE =
	"The automation's agent or pinned agent version is not available."
export const ENVIRONMENT_UNAVAILABLE_MESSAGE = "The automation's environment is not available."
export const RESOURCE_UNAVAILABLE_MESSAGE =
	"A file, artifact, skill or memory store the automation mounts is not available."
export const SESSION_CONFLICT_MESSAGE =
	"A session this run did not create already has the run's session id."

const refused = (error_type: string, message: string, unrecoverable: boolean) => ({
	opened: false as const,
	error_type,
	message,
	unrecoverable,
})

export class StartAutomationRun extends Domain.Policy("StartAutomationRun", {
	from: AutomationView,
	on: [AutomationFired],
}) {}

type RunTrigger = Pick<Policy.TriggerOf<typeof StartAutomationRun>, "source" | "state" | "event">

const startAutomationRun = Effect.gen(function* () {
	const automations = yield* Automation
	const opening = yield* OpenAutomationSessionDecision
	const sessionInputs = yield* SessionInputs
	return Effect.fn(function* ({ source, state, event }: RunTrigger) {
		if (state === null) {
			return
		}
		const run = {
			automation_id: source.id,
			run: event.run,
			trigger: event.trigger,
			scheduled_at: event.scheduled_at,
		}
		const fail = (error_type: string, message: string, unrecoverable: boolean) =>
			automations.send(
				new RecordAutomationRunFailed({
					...run,
					revision: state.revision,
					agent_id: state.agent_id,
					agent_version: state.agent_version,
					error_type,
					message,
					unrecoverable,
				}),
			)
		const inputs = state.session_inputs
		const incoming =
			event.incoming_event === undefined ? {} : { incoming_event: event.incoming_event }
		const outcome = yield* inputs === undefined
			? opening
					.send(
						new OpenAutomationSession({
							session_id: event.session_id,
							automation_id: source.id,
							agent_id: BoundedAgentId.make(state.agent_id),
							agent_version: state.agent_version,
							environment_id: BoundedEnvironmentId.make(state.environment_id),
							title: state.name,
							content: messageContent(state.text),
							...incoming,
						}),
						{ commandId: event.session_id },
					)
					.pipe(
						Effect.as({ opened: true as const }),
						Effect.catchTag("SessionAlreadyExists", () =>
							Effect.succeed(refused(SESSION_CONFLICT, SESSION_CONFLICT_MESSAGE, false)),
						),
						Effect.catchTag(["AgentNotFound", "AgentArchivedError", "AgentVersionNotFound"], () =>
							Effect.succeed(refused(AGENT_UNAVAILABLE, AGENT_UNAVAILABLE_MESSAGE, true)),
						),
						Effect.catchTag(["EnvironmentNotFound", "EnvironmentArchivedError"], () =>
							Effect.succeed(
								refused(ENVIRONMENT_UNAVAILABLE, ENVIRONMENT_UNAVAILABLE_MESSAGE, true),
							),
						),
					)
			: sessionInputs
					.open({
						session_id: event.session_id,
						automation_id: source.id,
						agent_id: state.agent_id,
						agent_version: state.agent_version,
						environment_id: state.environment_id,
						title: state.name,
						text: state.text,
						...incoming,
						inputs,
					})
					.pipe(
						Effect.as({ opened: true as const }),
						Effect.catchTag("SessionInputsRefused", (refusal) =>
							Effect.succeed(refused(refusal.error_type, refusal.message, refusal.unrecoverable)),
						),
						Effect.orDie,
					)
		if (!outcome.opened) {
			yield* fail(outcome.error_type, outcome.message, outcome.unrecoverable)
			return
		}
		yield* automations.send(
			new RecordAutomationRunStarted({
				...run,
				agent_id: state.agent_id,
				agent_version: state.agent_version,
			}),
		)
	})
})

export const StartAutomationRunLive = StartAutomationRun.toLayer(startAutomationRun)

export class EnsureAutomationRunStarted extends Domain.Policy("EnsureAutomationRunStarted", {
	from: Automation,
	on: [AutomationFired],
}) {}

export const EnsureAutomationRunStartedLive = EnsureAutomationRunStarted.toLayer(
	Effect.gen(function* () {
		const automations = yield* Automation
		const views = yield* AutomationView
		const start = yield* startAutomationRun
		return Effect.fn(function* ({ source, envelope, event }) {
			const { reported } = yield* automations.get(source)
			if (reported >= event.run) {
				return
			}
			yield* views
				.get(source, {
					atLeast: { stream: envelope.stream, version: envelope.seq },
				})
				.pipe(Effect.orDie)
			// The Automation records receipts in order. Recover any earlier openings before
			// reporting this one, using each firing's original projected inputs.
			for (let run = reported + 1; run <= event.run; run += 1) {
				const page = yield* views.list(source, {
					where: { _tag: "automation.fired", run },
					take: 1,
				})
				const fired = page.entries[0]
				if (
					fired?.event._tag !== "automation.fired" ||
					fired.event.run !== run ||
					fired.state === null
				) {
					return yield* Effect.die(
						new Error(`Firing ${run} is missing its projected Automation inputs.`),
					)
				}
				yield* start({ source, event: fired.event, state: fired.state })
			}
		})
	}),
)
