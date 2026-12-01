import * as Domain from "@alchemy.run/domain"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { DurableClock, DurableDeferred } from "effect/workflow"
import { ResourceId, SessionId } from "@checkfu/sdk/Schemas"
import type { AutomationNode, AutomationRunStep } from "@checkfu/sdk/Schemas"
import { SendUserInterrupt } from "../Session/SendUserInterrupt.command.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"
import {
	askDecision,
	automationAgentSignal,
	automationWaitSignal,
	checkEarlierFiring,
	interruptWorkflowAgent,
	openRunWait,
	recordRunResult,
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
import type { AutomationAgentResult } from "./Graph.ts"
import { AutomationFired } from "./RunAutomation.command.ts"
import { WorkflowHttp, WorkflowHttpRefused } from "./WorkflowHttp.external.ts"

export class ExecuteAutomationRun extends Domain.Saga("ExecuteAutomationRun", {
	key: ResourceId,
	input: {
		automation_id: AutomationId,
		snapshot: AutomationViewState,
		firing: AutomationFired,
	},
}) {}

export const ExecuteAutomationRunLive = ExecuteAutomationRun.toLayer(
	Effect.gen(function* () {
		const automations = yield* Automation
		const controls = yield* AutomationRunControl
		const sessions = yield* Session
		const execution = yield* makeAutomationRunExecution
		const http = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowHttp))
		const prepareWait = Effect.fn(function* (
			run_id: string,
			automation_id: AutomationId,
			trigger: AutomationFired["trigger"],
			node: string,
			request: {
				readonly kind: "delay" | "approval"
				readonly message: string | null
				readonly seconds: number
			},
		) {
			const duration = request.seconds * 1000
			const deadline = (yield* Clock.currentTimeMillis) + duration
			yield* controls.send(
				new OpenAutomationRunWait({
					run_id,
					automation_id,
					trigger,
					wait: { node, kind: request.kind, message: request.message, deadline },
				}),
				{ commandId: `wait:${node}` },
			)
		})
		const waitFor = Effect.fn(function* (
			run_id: string,
			automation_id: AutomationId,
			trigger: AutomationFired["trigger"],
			node: string,
			request: {
				readonly kind: "delay" | "approval"
				readonly message: string | null
				readonly seconds: number
			},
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
			const signal = automationAgentSignal(session_id)
			const timeout = Effect.gen(function* () {
				yield* DurableClock.sleep({
					name: `agent-timeout/${id}`,
					duration: (node.timeout ?? 3600) * 1000,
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
				name: `agent-resolution/${id}`,
				success: signal.successSchema,
				error: Schema.Never,
				effects: [DurableDeferred.await(signal), timeout],
			})
			if (settled.error?.type === "workflow_agent_timeout") {
				yield* interruptWorkflowAgent(
					id,
					sessions
						.send(new SendUserInterrupt({ session_id }), {
							commandId: `workflow-timeout/${key}/${id}`,
						})
						.pipe(Effect.ignore),
				)
			}
			return { ...settled, session_id }
		})
		return Effect.fn(function* ({
			key,
			automation_id,
			snapshot,
			firing,
		}: typeof ExecuteAutomationRun.workflow.payloadSchema.Type) {
			// The legacy history stream records each firing in order. Wait durably for the
			// preceding opening verdict so a result cannot jump over an unreported firing.
			let retry = 0
			while (
				!(yield* checkEarlierFiring(
					retry,
					automations
						.get(automation_id)
						.pipe(Effect.map(({ reported }) => reported >= firing.run - 1)),
				))
			) {
				yield* DurableClock.sleep({
					name: `prior-run/${retry}`,
					duration: "1 second",
					inMemoryThreshold: 0,
				})
				retry += 1
			}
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
)
