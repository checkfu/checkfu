import * as Domain from "@alchemy.run/domain"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { DurableClock, DurableDeferred } from "effect/workflow"
import {
	MAX_AUTOMATION_CHILD_DEPTH,
	MAX_AUTOMATION_CRITERIA_ATTEMPTS,
	ResourceId,
	SessionId,
} from "@checkfu/sdk/Schemas"
import type { AutomationNode, AutomationRunStep } from "@checkfu/sdk/Schemas"
import { SendUserInterrupt } from "../Session/SendUserInterrupt.command.ts"
import { messageContent, SendUserMessage } from "../Session/SendUserMessage.command.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { Automation } from "./Automation.aggregate.ts"
import { criteriaAttempt, criteriaQuestions } from "./AgentCriteria.ts"
import { AutomationId, automationRunId } from "./Automation.id.ts"
import {
	askDecision,
	askWorkflowCriteria,
	automationAgentSignal,
	automationChildSignal,
	automationWaitSignal,
	callWorkflowTool,
	executeWorkflowCode,
	interruptWorkflowAgent,
	openRunWait,
	openWorkflowChild,
	recordRunResult,
	reviseWorkflowAgent,
	sendWorkflowHttp,
	settleWaitTimer,
	startWorkflowAgent,
} from "./AutomationRunActivities.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import {
	AutomationWaitResolution,
	OpenAutomationRunWait,
	ResolveAutomationRunWait,
} from "./AutomationRunWait.command.ts"
import { evaluateAutomationRun, makeAutomationRunExecution } from "./AutomationRunExecution.ts"
import type { AutomationRunTrigger } from "./AutomationRunExecution.ts"
import type { AutomationSnapshot } from "./AutomationView.view.ts"
import { AutomationViewState } from "./AutomationView.view.ts"
import type {
	AutomationAgentResult,
	JudgmentFailure,
	RenderedAutomationChild,
	RenderedAutomationWait,
} from "./Graph.ts"
import { DEFAULT_DECIDE_MODEL } from "./Graph.ts"
import { AutomationFired, RunAutomation } from "./RunAutomation.command.ts"
import { AutomationChildOutcome } from "./WorkflowChild.ts"
import { WorkflowHttp, WorkflowHttpRefused } from "./WorkflowHttp.external.ts"
import { WorkflowCode, WorkflowCodeRefused } from "./WorkflowCode.external.ts"
import { WorkflowTool, WorkflowToolRefused } from "./WorkflowTool.external.ts"

export class ExecuteAutomationRun extends Domain.Saga("ExecuteAutomationRun", {
	key: ResourceId,
	input: {
		automation_id: AutomationId,
		snapshot: AutomationViewState,
		firing: AutomationFired,
	},
}) {}

const childFailure = (error_type: string, message: string) =>
	Effect.fail({ error_type, message, unrecoverable: false } satisfies JudgmentFailure)

export const ExecuteAutomationRunLive = ExecuteAutomationRun.toLayer(
	Effect.gen(function* () {
		const automations = yield* Automation
		const controls = yield* AutomationRunControl
		const sessions = yield* Session
		const random = yield* SecureRandom.SecureRandom
		const execution = yield* makeAutomationRunExecution
		const http = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowHttp))
		const code = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowCode))
		const tools = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowTool))
		const runChild = Effect.fn(function* (
			key: string,
			ancestors: ReadonlyArray<AutomationId>,
			id: string,
			request: RenderedAutomationChild,
		) {
			if (
				ancestors.length > MAX_AUTOMATION_CHILD_DEPTH ||
				ancestors.includes(request.automation_id)
			) {
				return yield* childFailure(
					"workflow_child_cycle_or_depth",
					"The child automation would repeat an ancestor or exceed the nesting limit.",
				)
			}
			const child = yield* openWorkflowChild(
				id,
				automations
					.send(
						new RunAutomation({
							automation_id: request.automation_id,
							delivery: { source: "manual", body: request.body },
							parent: { run_id: key, activity: id, ancestors },
						}),
						{ commandId: `workflow-child/${key}/${id}` },
					)
					.pipe(
						Effect.map(({ reply }) => automationRunId(request.automation_id, reply.run)),
						Effect.orElseSucceed(() => null),
					),
			)
			if (child === null) {
				return yield* childFailure(
					"workflow_child_unavailable",
					"The child automation could not be started.",
				)
			}
			const outcome = yield* DurableDeferred.raceAll({
				name: `child-resolution/${id}`,
				success: Schema.NullOr(AutomationChildOutcome),
				error: Schema.Never,
				effects: [
					DurableDeferred.await(automationChildSignal(id)),
					DurableClock.sleep({
						name: `child-timeout/${id}`,
						duration: request.timeout * 1000,
						inMemoryThreshold: 0,
					}).pipe(Effect.as(null)),
				],
			})
			if (outcome === null) {
				return yield* childFailure(
					"workflow_child_timeout",
					`Child run ${child} did not finish before the deadline.`,
				)
			}
			if (outcome.status === "failed" || outcome.status === "cancelled") {
				return yield* childFailure(
					"workflow_child_failed",
					`Child run ${child} ${outcome.status}${outcome.error === undefined ? "." : ` (${outcome.error}).`}`,
				)
			}
			return { run_id: child, ...outcome }
		})
		const prepareWait = Effect.fn(function* (
			run_id: string,
			automation_id: AutomationId,
			trigger: AutomationFired["trigger"],
			node: string,
			request: RenderedAutomationWait,
		) {
			if ((yield* controls.get(run_id)).wait?.node === node) {
				return
			}
			const duration = request.seconds * 1000
			const deadline = (yield* Clock.currentTimeMillis) + duration
			const token = request.kind === "signal" ? yield* random.uuidV4() : undefined
			yield* controls.send(
				new OpenAutomationRunWait({
					run_id,
					automation_id,
					trigger,
					wait: {
						node,
						kind: request.kind,
						message: request.message,
						deadline,
						...(token === undefined ? {} : { token }),
					},
				}),
				{ commandId: `wait:${node}` },
			)
		})
		const waitFor = Effect.fn(function* (
			run_id: string,
			automation_id: AutomationId,
			trigger: AutomationFired["trigger"],
			node: string,
			request: RenderedAutomationWait,
		) {
			yield* openRunWait(node, prepareWait(run_id, automation_id, trigger, node, request))
			const signal = automationWaitSignal(node)
			const expire = Effect.gen(function* () {
				yield* DurableClock.sleep({
					name: `node-wait/${node}`,
					duration: request.seconds * 1000,
					inMemoryThreshold: 0,
				})
				const resolution = yield* settleWaitTimer(
					node,
					controls
						.send(
							new ResolveAutomationRunWait({
								run_id,
								node,
								resolution: request.kind === "delay" ? "elapsed" : "timed_out",
								at: yield* Clock.currentTimeMillis,
							}),
						)
						.pipe(
							Effect.flatMap(({ events: [event] }) =>
								event?._tag === "automation_run.wait_resolved"
									? Effect.succeed(event.resolution)
									: Effect.map(controls.get(run_id), (state) =>
											state.wait?.node === node ? state.resolution : null,
										),
							),
						),
				)
				return resolution ?? (yield* DurableDeferred.await(signal))
			})
			return yield* DurableDeferred.raceAll({
				name: `node-resolution/${node}`,
				success: AutomationWaitResolution,
				error: Schema.Never,
				effects: [DurableDeferred.await(signal), expire],
			})
		})
		const waitForAgentTurn = Effect.fn(function* (
			key: string,
			id: string,
			session_id: SessionId,
			turn: number,
			timeoutSeconds: number,
		) {
			const label = turn === 1 ? id : `${id}/${turn}`
			const signal = automationAgentSignal(session_id, turn)
			const timeout = Effect.gen(function* () {
				yield* DurableClock.sleep({
					name: `agent-timeout/${label}`,
					duration: timeoutSeconds * 1000,
					inMemoryThreshold: 0,
				})
				return {
					exit: "error" as const,
					error: {
						type: "workflow_agent_timeout",
						message: "The agent did not finish before its timeout.",
					},
				}
			})
			const settled = yield* DurableDeferred.raceAll({
				name: `agent-resolution/${label}`,
				success: signal.successSchema,
				error: Schema.Never,
				effects: [DurableDeferred.await(signal), timeout],
			})
			if (settled.error?.type === "workflow_agent_timeout") {
				yield* interruptWorkflowAgent(
					label,
					sessions
						.send(new SendUserInterrupt({ session_id }), {
							commandId: `workflow-timeout/${key}/${label}`,
						})
						.pipe(Effect.ignore),
				)
			}
			return settled
		})
		const runAgent = Effect.fn(function* (
			key: string,
			trigger: AutomationRunTrigger & { readonly state: AutomationSnapshot },
			id: string,
			node: Extract<AutomationNode, { readonly type: "agent" }>,
			steps: ReadonlyArray<AutomationRunStep>,
		) {
			const session_id = SessionId.make(`${trigger.event.session_id}_${id}`)
			const open = yield* startWorkflowAgent(
				id,
				execution.openAgent(trigger, session_id, node, steps, {
					run_id: key,
					automation_id: trigger.source.id,
					node: id,
				}),
			)
			if (!open.opened) {
				return {
					exit: "error",
					error: { type: open.error_type, message: open.message },
				} satisfies AutomationAgentResult
			}
			const criteria = node.criteria
			const trace: Array<NonNullable<AutomationRunStep["criteria"]>[number]> = []
			let turn = 1
			let attempt = 1
			for (;;) {
				const reply = yield* waitForAgentTurn(key, id, session_id, turn, node.timeout ?? 3600)
				if (reply.exit !== "done" || criteria === undefined) {
					return {
						...reply,
						session_id,
						...(trace.length === 0 ? {} : { criteria: trace }),
					} satisfies AutomationAgentResult
				}
				const answer = yield* Effect.result(
					askWorkflowCriteria(
						id,
						attempt,
						execution.judgment.askMany({
							automation_id: trigger.source.id,
							run: trigger.event.run,
							node: id,
							model: DEFAULT_DECIDE_MODEL,
							state: reply.output ?? "",
							questions: criteriaQuestions(criteria),
							...(criteria.provider_credential_id === undefined
								? {}
								: { provider_credential_id: criteria.provider_credential_id }),
						}),
					),
				)
				if (Result.isFailure(answer)) {
					return {
						...reply,
						exit: "error",
						session_id,
						criteria: trace,
						error: { type: answer.failure.error_type, message: answer.failure.message },
					} satisfies AutomationAgentResult
				}
				const reviewed = criteriaAttempt(criteria, attempt, answer.success)
				if (reviewed === null) {
					return {
						...reply,
						exit: "error",
						session_id,
						criteria: trace,
						error: {
							type: "judgment_invalid",
							message: "The model did not return a probability for every criterion.",
						},
					} satisfies AutomationAgentResult
				}
				trace.push(reviewed.trace)
				if (reviewed.revise.length === 0) {
					return { ...reply, session_id, criteria: trace } satisfies AutomationAgentResult
				}
				if (attempt >= (criteria.max_attempts ?? 3)) {
					return {
						...reply,
						exit: "not_met",
						session_id,
						criteria: trace,
					} satisfies AutomationAgentResult
				}
				const message = [
					"Revise your previous reply to meet these checks.",
					...reviewed.revise,
				].join("\n")
				const next = yield* reviseWorkflowAgent(
					id,
					attempt,
					sessions
						.send(new SendUserMessage({ session_id, content: messageContent(message) }), {
							commandId: `workflow-revision/${key}/${id}/${attempt}`,
						})
						.pipe(
							Effect.map(({ reply }) => reply.turn),
							Effect.orElseSucceed(() => null),
						),
				)
				if (next === null || next !== turn + 1 || next > MAX_AUTOMATION_CRITERIA_ATTEMPTS) {
					return {
						...reply,
						exit: "error",
						session_id,
						criteria: trace,
						error: {
							type: "workflow_agent_revision_failed",
							message: "The agent session could not accept the revision.",
						},
					} satisfies AutomationAgentResult
				}
				attempt += 1
				turn = next
			}
		})
		return Effect.fn(function* ({
			key,
			automation_id,
			snapshot,
			firing,
		}: typeof ExecuteAutomationRun.workflow.payloadSchema.Type) {
			const trigger = { source: { id: automation_id }, state: snapshot, event: firing }
			const outcome =
				snapshot.graph === undefined && firing.replay === undefined
					? undefined
					: yield* evaluateAutomationRun(
							trigger,
							(input) => askDecision(input.node, execution.judgment.ask(input)),
							{
								agent: (id, node, steps) => runAgent(key, trigger, id, node, steps),
								wait: (id, request) => waitFor(key, automation_id, firing.trigger, id, request),
								child: (id, request) =>
									runChild(key, [...(firing.parent?.ancestors ?? []), automation_id], id, request),
								tool: (id, request) =>
									callWorkflowTool(
										id,
										tools === undefined
											? Effect.fail(
													WorkflowToolRefused.make({
														error_type: "tool_unavailable",
														message: "Workflow tools are unavailable on this deployment.",
														unrecoverable: false,
													}),
												)
											: Effect.map(
													tools.call({ call_id: `${key}/${id}`, request }),
													({ output }) => output,
												),
									),
								code: (id, request) =>
									executeWorkflowCode(
										id,
										code === undefined
											? Effect.fail(
													WorkflowCodeRefused.make({
														error_type: "code_unavailable",
														message: "The workflow script sandbox is unavailable.",
														unrecoverable: false,
													}),
												)
											: Effect.map(
													code.run({ call_id: `${key}/${id}`, request }),
													({ output }) => output,
												),
									),
								http: (id, request) =>
									sendWorkflowHttp(
										id,
										http === undefined
											? Effect.fail(
													WorkflowHttpRefused.make({
														error_type: "http_unavailable",
														message: "HTTP workflow actions are unavailable on this deployment.",
														unrecoverable: false,
													}),
												)
											: Effect.map(
													http.send({ call_id: `${key}/${id}`, request }),
													({ output }) => output,
												),
									),
							},
						)
			yield* recordRunResult(execution.execute(trigger, outcome))
		})
	}),
).pipe(Layer.provide(SecureRandom.layerWebCrypto))
