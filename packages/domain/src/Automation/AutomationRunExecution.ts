import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"
import { BoundedAgentId, BoundedEnvironmentId } from "../Session/AdmitSession.command.ts"
import { incomingEventText } from "./IncomingAutomationEvent.ts"
import { automationRunId } from "./Automation.id.ts"
import { runUsage } from "./AutomationWorkflowUsage.ts"
import type { AutomationId } from "./Automation.id.ts"
import type { AutomationNode, AutomationRunStep, WorkflowSessionLink } from "@checkfu/sdk/Schemas"
import type { SessionId } from "../Session/Session.id.ts"
import type { AutomationSnapshot } from "./AutomationView.view.ts"
import {
	decodeSessionInputs,
	encodeSessionInputs,
	hasAutomationSessionInputs,
	NO_SESSION_INPUTS,
	overrideAutomationSessionInputs,
} from "./AutomationTypes.ts"
import {
	DEFAULT_DECIDE_MODEL,
	GRAPH_UNUSABLE,
	decodeGraph,
	decodeRunSteps,
	encodeRunSteps,
	renderStartingMessage,
	triggerContext,
	walkGraph,
} from "./Graph.ts"
import type { AutomationEffects, GraphOutcome, JudgmentAnswer, JudgmentFailure } from "./Graph.ts"
import { Judgment, JudgmentUnresolved } from "./Judgment.external.ts"
import { OpenAutomationSession } from "./OpenAutomationSession.command.ts"
import { OpenAutomationSessionDecision } from "./OpenAutomationSession.decision.ts"
import { RecordAutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { RecordAutomationRunStarted } from "./RecordAutomationRunStarted.command.ts"
import { RouteAutomationRun } from "./RouteAutomationRun.command.ts"
import type { AutomationRunVerdict } from "./RouteAutomationRun.command.ts"
import { nodeVisitKey } from "./WorkflowLoop.ts"
import { RecordAutomationRunFailedDecision } from "./RecordAutomationRunFailed.decision.ts"
import { RecordAutomationRunStartedDecision } from "./RecordAutomationRunStarted.decision.ts"
import { RouteAutomationRunDecision } from "./RouteAutomationRun.decision.ts"
import { SessionInputs } from "./SessionInputs.external.ts"
import type { AutomationFired } from "./RunAutomation.command.ts"

export const AGENT_UNAVAILABLE = "agent_unavailable"
export const ENVIRONMENT_UNAVAILABLE = "environment_unavailable"
export const SESSION_CONFLICT = "session_conflict"
export const RESOURCE_UNAVAILABLE = "resource_unavailable"

export const AGENT_UNAVAILABLE_MESSAGE =
	"The automation's agent or pinned agent version is not available."
export const ENVIRONMENT_UNAVAILABLE_MESSAGE = "The automation's environment is not available."
export const RESOURCE_UNAVAILABLE_MESSAGE =
	"A file, artifact, skill or memory store the automation mounts is not available."
export const GRAPH_UNUSABLE_MESSAGE = "The automation's nodes cannot be followed."
export const SESSION_CONFLICT_MESSAGE =
	"A session this run did not create already has the run's session id."

const refused = (error_type: string, message: string, unrecoverable: boolean) => ({
	opened: false as const,
	error_type,
	message,
	unrecoverable,
})

const verdictOf = (outcome: GraphOutcome): AutomationRunVerdict => {
	switch (outcome.kind) {
		case "agent":
			return { _tag: "Agent" }
		case "ended":
			return { _tag: "Ended" }
		case "cancelled":
			return { _tag: "Cancelled" }
		case "completed":
			return {
				_tag: "Completed",
				...(outcome.result === undefined ? {} : { result: outcome.result }),
			}
		case "failed":
			return {
				_tag: "Failed",
				error_type: outcome.error_type,
				message: outcome.message,
				unrecoverable: outcome.unrecoverable,
			}
		case "waiting":
			return {
				_tag: "Failed",
				error_type: "workflow_runtime_unavailable",
				message: "The workflow could not schedule its wait.",
				unrecoverable: false,
			}
	}
}

export interface AutomationRunTrigger {
	readonly source: { readonly id: AutomationId }
	readonly state: AutomationSnapshot | null
	readonly event: AutomationFired
	readonly inputEvent?: AutomationFired
	readonly priorSteps?: ReadonlyArray<AutomationRunStep>
}

export const automationAgentPin = (
	state: AutomationSnapshot,
	node: Extract<AutomationNode, { readonly type: "agent" }> | undefined,
) => {
	const id = node?.agent?.id ?? state.agent_id
	const version = node?.agent?.version ?? state.agent_version
	return id === null || version === null ? null : { id, version }
}

export const resolveAutomationRunJudgment = Effect.map(
	Effect.serviceOption(Judgment),
	Option.getOrElse(() => JudgmentUnresolved),
)

export const makeAutomationRunExecution = Effect.fnUntraced(function* (
	judgment: typeof Judgment.Service,
) {
	const routing = yield* RouteAutomationRunDecision
	const starts = yield* RecordAutomationRunStartedDecision
	const failures = yield* RecordAutomationRunFailedDecision
	const opening = yield* OpenAutomationSessionDecision
	const sessionInputs = yield* SessionInputs
	const route = Effect.fn(function* (
		source: AutomationRunTrigger["source"],
		state: NonNullable<AutomationRunTrigger["state"]>,
		event: AutomationRunTrigger["event"],
		evaluated?: GraphOutcome,
		metered?: ReadonlyArray<AutomationRunStep>,
	) {
		if (state.graph === undefined && event.replay === undefined && event.parent === undefined) {
			return { toAgent: true as const }
		}
		const outcome =
			evaluated ?? (yield* evaluateAutomationRun({ source, state, event }, judgment.ask))
		// Each step is already in AutomationRunProgress. The terminal event has a smaller size budget.
		const steps = encodeRunSteps(outcome.steps) ?? "[]"
		const receipt = yield* routing.send(
			new RouteAutomationRun({
				automation_id: source.id,
				run_id: automationRunId(source.id, event.run),
				run: event.run,
				trigger: event.trigger,
				scheduled_at: event.scheduled_at,
				revision: state.revision,
				agent_id: state.agent_id,
				agent_version: state.agent_version,
				steps,
				...runUsage(event.workflow_metering, metered ?? outcome.steps),
				...(event.replay === undefined ? {} : { rerun_of: event.replay.from }),
				...(event.parent === undefined ? {} : { parent: event.parent }),
				verdict: verdictOf(outcome),
			}),
			{ commandId: `route:${event.session_id}` },
		)
		const claimed = receipt.events.find((item) => item._tag === "automation.run_routed")
		return claimed?._tag === "automation.run_routed"
			? { toAgent: true as const, steps: claimed.steps, path: outcome.steps }
			: { toAgent: false as const }
	})
	const openAgent = Effect.fn(function* (
		{
			source,
			state,
			event,
			inputEvent = event,
		}: AutomationRunTrigger & { readonly state: AutomationSnapshot },
		session_id: SessionId,
		node: Extract<AutomationNode, { readonly type: "agent" }> | undefined,
		steps: ReadonlyArray<AutomationRunStep>,
		link?: WorkflowSessionLink,
	) {
		const agent = automationAgentPin(state, node)
		if (agent === null) {
			return refused(AGENT_UNAVAILABLE, AGENT_UNAVAILABLE_MESSAGE, false)
		}
		const { id: agent_id, version: agent_version } = agent
		const environment_id = node?.environment_id ?? state.environment_id
		if (environment_id === null) {
			return refused(ENVIRONMENT_UNAVAILABLE, ENVIRONMENT_UNAVAILABLE_MESSAGE, false)
		}
		const promptText = node?.prompt ?? state.text
		if (promptText === null) {
			return refused(GRAPH_UNUSABLE, "The agent node has no prompt.", false)
		}
		const prompt = renderStartingMessage(promptText, () => triggerContext(inputEvent), steps)
		if (!prompt.ok) {
			return refused(prompt.error_type, prompt.message, false)
		}
		let inputs = state.session_inputs
		if (node !== undefined && hasAutomationSessionInputs(node)) {
			const defaults =
				inputs === undefined
					? NO_SESSION_INPUTS
					: Option.getOrUndefined(decodeSessionInputs(inputs))
			inputs =
				defaults === undefined
					? undefined
					: encodeSessionInputs(overrideAutomationSessionInputs(defaults, node))
			if (inputs === undefined) {
				return refused(
					RESOURCE_UNAVAILABLE,
					"The agent's resolved session inputs cannot be stored.",
					false,
				)
			}
		}
		const incomingEvent = inputEvent.incoming_event
		return yield* inputs === undefined
			? opening
					.send(
						new OpenAutomationSession({
							session_id,
							workspace_id: state.workspace_id,
							automation_id: source.id,
							...(link === undefined ? {} : { automation_run: link }),
							agent_id: BoundedAgentId.make(agent_id),
							agent_version,
							environment_id: BoundedEnvironmentId.make(environment_id),
							title: state.name,
							text: prompt.text,
							resources: [],
							vault_ids: [],
							metadata: EMPTY_RESOURCE_METADATA,
							...(incomingEvent === undefined
								? {}
								: { incoming_text: incomingEventText(incomingEvent) }),
						}),
						{ commandId: session_id },
					)
					.pipe(
						Effect.as({ opened: true as const }),
						Effect.catchTag("SessionAlreadyExists", () =>
							Effect.succeed(refused(SESSION_CONFLICT, SESSION_CONFLICT_MESSAGE, false)),
						),
						Effect.catchTag(["AgentNotFound", "AgentArchivedError", "AgentVersionNotFound"], () =>
							Effect.succeed(refused(AGENT_UNAVAILABLE, AGENT_UNAVAILABLE_MESSAGE, true)),
						),
						Effect.catchTag(
							["EnvironmentNotFound", "EnvironmentArchivedError", "SelfHostedSecretsUnavailable"],
							() =>
								Effect.succeed(
									refused(ENVIRONMENT_UNAVAILABLE, ENVIRONMENT_UNAVAILABLE_MESSAGE, true),
								),
						),
					)
			: sessionInputs
					.open({
						session_id,
						workspace_id: state.workspace_id,
						automation_id: source.id,
						...(link === undefined ? {} : { automation_run: link }),
						agent_id,
						agent_version,
						environment_id,
						title: state.name,
						text: prompt.text,
						...(incomingEvent === undefined ? {} : { incoming_event: incomingEvent }),
						inputs,
					})
					.pipe(
						Effect.as({ opened: true as const }),
						Effect.catchTag("SessionInputsRefused", (refusal) =>
							Effect.succeed(refused(refusal.error_type, refusal.message, refusal.unrecoverable)),
						),
						Effect.orDie,
					)
	})
	const execute = Effect.fn(function* (
		{ source, state, event, inputEvent, priorSteps }: AutomationRunTrigger,
		evaluated?: GraphOutcome,
		metered?: ReadonlyArray<AutomationRunStep>,
	) {
		if (state === null) {
			return
		}
		const run = {
			automation_id: source.id,
			run_id: automationRunId(source.id, event.run),
			run: event.run,
			trigger: event.trigger,
			scheduled_at: event.scheduled_at,
			...(event.replay === undefined ? {} : { rerun_of: event.replay.from }),
			...(event.parent === undefined ? {} : { parent: event.parent }),
		}
		const routed = yield* route(source, state, event, evaluated, metered)
		if (!routed.toAgent) {
			return
		}
		const report = { ...run, ...runUsage(event.workflow_metering, metered ?? routed.path) }
		const fail = (error_type: string, message: string, unrecoverable: boolean) =>
			failures.send(
				new RecordAutomationRunFailed({
					...report,
					revision: state.revision,
					agent_id: state.agent_id,
					agent_version: state.agent_version,
					error_type,
					message,
					unrecoverable,
					...(routed.steps === undefined ? {} : { steps: routed.steps }),
				}),
			)
		const steps = routed.path ?? decodeRunSteps(routed.steps)
		const id = steps.at(-1)?.node
		const graph = Option.getOrUndefined(decodeGraph(state.graph))
		const node = id === undefined ? undefined : graph?.nodes[id]
		const agentNode = node?.type === "agent" ? node : undefined
		const agent = automationAgentPin(state, agentNode)
		if (agent === null) {
			yield* fail(AGENT_UNAVAILABLE, AGENT_UNAVAILABLE_MESSAGE, false)
			return
		}
		const outcome = yield* openAgent(
			{ source, state, event, ...(inputEvent === undefined ? {} : { inputEvent }) },
			event.session_id,
			agentNode,
			priorSteps === undefined ? steps : [...priorSteps, ...steps],
			{
				run_id: automationRunId(source.id, event.run),
				automation_id: source.id,
				node: id ?? "agent",
			},
		)
		if (!outcome.opened) {
			yield* fail(
				outcome.error_type,
				outcome.message,
				outcome.unrecoverable &&
					agentNode?.agent === undefined &&
					agentNode?.environment_id === undefined,
			)
			return
		}
		yield* starts.send(
			new RecordAutomationRunStarted({
				...report,
				agent_id: agent.id,
				agent_version: agent.version,
				...(routed.steps === undefined ? {} : { steps: routed.steps }),
			}),
		)
	})
	return { execute, openAgent }
})

export const evaluateAutomationRun = Effect.fn(function* <R>(
	{
		source,
		state,
		event,
		inputEvent = event,
	}: AutomationRunTrigger & { readonly state: AutomationSnapshot },
	ask: (
		input: Parameters<typeof Judgment.Service.ask>[0],
		activity: string,
	) => Effect.Effect<JudgmentAnswer, JudgmentFailure, R>,
	effects?: AutomationEffects<R>,
	inline?: { readonly start: string; readonly inputs: ReadonlyArray<AutomationRunStep> },
): Effect.fn.Return<GraphOutcome, never, R> {
	const graph = Option.getOrUndefined(decodeGraph(state.graph))
	return graph === undefined
		? {
				kind: "failed" as const,
				steps: [],
				error_type: GRAPH_UNUSABLE,
				message: GRAPH_UNUSABLE_MESSAGE,
				unrecoverable: true,
			}
		: yield* walkGraph(
				{
					...graph,
					start: inline?.start ?? event.recovery?.node ?? event.replay?.start ?? graph.start,
				},
				() => triggerContext(inputEvent),
				(node, decide, text, visit) =>
					ask(
						{
							automation_id: source.id,
							run: event.run,
							node,
							model: decide.model ?? DEFAULT_DECIDE_MODEL,
							state: text,
							question: decide.question,
							...(decide.provider_credential_id === undefined
								? {}
								: { provider_credential_id: decide.provider_credential_id }),
						},
						nodeVisitKey(node, visit),
					),
				effects,
				event.parent !== undefined || inline !== undefined,
				undefined,
				inline === undefined ? undefined : { inputs: inline.inputs },
			)
})
