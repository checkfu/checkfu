import type { RuntimeContext } from "alchemy/RuntimeContext"
import {
	DEFAULT_DECIDE_MODEL,
	JUDGMENT_UNAVAILABLE,
	WORKFLOW_PARKED,
	WorkflowResources,
	criteriaArtifactRead,
	isWorkflowParked,
} from "@checkfu/domain/Automation"
import type {
	AutomationBatchResult,
	WorkflowParked,
	AutomationEffects,
} from "@checkfu/domain/Automation"
import { MessageText, SessionId } from "@checkfu/domain/Session"
import type { TurnOutput } from "@checkfu/pi/session-protocol"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	DEFAULT_AUTOMATION_BATCH_CONCURRENCY,
	MAX_BATCH_ITEM_JSON_LENGTH,
	MAX_WORKFLOW_AGENT_OUTPUT_LENGTH,
	PositiveInt,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import type {
	AutomationRunStep,
	AutomationCriteria,
	AutomationQuestion,
} from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { outliveInterrupt } from "../CloudflareWaitUntil.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import type { AutomationClientService } from "./AutomationClient.ts"
import { LocalAutomationRun } from "./AutomationRun.do.ts"
import type { RunBatchItemState } from "./AutomationStore.ts"
import { nodeVisitKey, parseRunPosition } from "./AutomationRunRecords.ts"
import type { ExecuteGraphRunParams, RunDrive } from "./AutomationRunDrive.ts"
import type { RunUsage } from "./AutomationRunUsage.ts"
import {
	RUNNING_SLOT_POLL,
	runningLimitMessage,
	stopStepTurn,
	whenRunningSlotFrees,
} from "./AutomationRunAgentSession.ts"
import type { AgentSessions } from "./AutomationRunAgentSession.ts"

const utf8 = new TextEncoder()
const DEFAULT_YES_NO_SURE_AT = 0.7

/** The outcome of a batch item whose reply was checked against the step's output schema. */
const checkedBatchItem = (sessionId: string, graded: TurnOutput | undefined): RunBatchItemState => {
	const failed = (errorType: string, message: string): RunBatchItemState => ({
		type: "failed",
		sessionId,
		errorType,
		message: message.slice(0, MAX_WORKFLOW_AGENT_OUTPUT_LENGTH),
	})
	if (graded?.status !== "valid") {
		return failed(
			"workflow_batch_item_output_invalid",
			`The item's reply did not match output_schema. ${graded?.errors.join(" ") ?? ""}`.trimEnd(),
		)
	}
	const output = JSON.stringify(graded.value)
	return output.length > MAX_BATCH_ITEM_JSON_LENGTH
		? failed(
				"workflow_batch_item_output_too_large",
				`The item's JSON value is longer than ${MAX_BATCH_ITEM_JSON_LENGTH} characters.`,
			)
		: { type: "done", sessionId, output }
}

const criteriaQuestions = (
	criteria: AutomationCriteria,
): Readonly<Record<string, AutomationQuestion>> =>
	Object.fromEntries(criteria.checks.map(({ name, ask }) => [name, { type: "yes_no", ask }]))

type CriteriaAttemptRecord = NonNullable<AutomationRunStep["criteria"]>[number]

const evaluateCriteriaAttempt = (
	criteria: AutomationCriteria,
	attempt: number,
	answer: {
		readonly probabilities: Readonly<Record<string, ReadonlyArray<number>>>
		readonly input_tokens?: number
		readonly artifact?: CriteriaAttemptRecord["artifact"]
	},
) => {
	const sure = criteria.sure_at ?? DEFAULT_YES_NO_SURE_AT
	const checks: Array<readonly [string, CriteriaAttemptRecord["checks"][string]]> = []
	const revise: Array<string> = []
	for (const check of criteria.checks) {
		const probability = answer.probabilities[check.name]?.[0]
		if (
			probability === undefined ||
			!Number.isFinite(probability) ||
			probability < 0 ||
			probability > 1
		) {
			return null
		}
		const verdict = probability >= sure ? "yes" : probability <= 1 - sure ? "no" : "unsure"
		checks.push([check.name, { answer: verdict, probability }])
		if (verdict === "no" || (verdict === "unsure" && criteria.on_unsure !== "accept")) {
			revise.push(`- ${check.name}: ${check.ask.slice(0, 512)}`)
		}
	}
	const trace: CriteriaAttemptRecord = {
		attempt,
		checks: Object.fromEntries(checks),
		...(answer.input_tokens === undefined ? {} : { input_tokens: answer.input_tokens }),
		...(answer.artifact === undefined ? {} : { artifact: answer.artifact }),
	}
	return { trace, revise }
}

const criteriaArtifactContent = Schema.is(
	Schema.Struct({ content: Schema.String, version: PositiveInt }),
)

// How soon a run whose agent step's turn still runs asks after it again: soon at first, then
// less often as the turn runs on, so a long turn rings its run's alarm a few times a minute.
const agentTurnRingMs = (runningMs: number) => Math.min(15_000, 2000 + Math.floor(runningMs / 2))

/** The steps an agent does: one turn checked against its criteria, or a batch of items. */
export const makeAgentSteps = Effect.fnUntraced(function* ({
	withRuntime,
	openAgentSession,
	readSettledAgentTurn,
}: {
	readonly withRuntime: <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => Effect.Effect<A, E>
} & AgentSessions) {
	const sessions = yield* SessionClient
	const sessionRunner = yield* SessionRunner
	const resourcesOpt = yield* Effect.serviceOption(WorkflowResources)

	return ({
		params,
		runStub,
		drive: { progress, patchPosition, markInFlight },
		judgment,
		budgeted,
	}: {
		readonly params: ExecuteGraphRunParams
		readonly runStub: ReturnType<AutomationClientService["forRun"]>
		readonly drive: RunDrive
		readonly judgment: RunUsage["judgment"]
		readonly budgeted: boolean
	}) => {
		/**
		 * Stops a turn the step has just stored if its run was cancelled. A cancel marks the run before it looks for
		 * stored turns, so one of the two finds the turn.
		 */
		const stoppedByCancel = Effect.fnUntraced(function* (sessionId: SessionId, turn: number) {
			const { cancel_requested } = yield* runStub.getDetails()
			if (cancel_requested) {
				yield* stopStepTurn(sessions, sessionRunner, params.workspaceId, sessionId, turn).pipe(
					Effect.ignoreCause,
				)
			}
			return cancel_requested
		})
		return {
			batch: (id, node, items, prompt, steps, visit) =>
				Effect.gen(function* () {
					yield* markInFlight
					const concurrency = node.concurrency ?? DEFAULT_AUTOMATION_BATCH_CONCURRENCY
					const timeoutSeconds = node.timeout ?? 3600
					const pieced = (yield* LocalAutomationRun)?.runId === params.runId
					const sessionPrefix = params.isInlineBranch
						? `sess_${params.runId}`
						: params.trigger.session_id
					const agentNode = {
						type: "agent" as const,
						...(node.agent === undefined ? {} : { agent: node.agent }),
						...(node.environment_id === undefined ? {} : { environment_id: node.environment_id }),
						...(node.timeout === undefined ? {} : { timeout: node.timeout }),
					}
					const agent = node.agent ?? {
						id: params.details.agent_id,
						version: params.details.agent_version,
					}
					const done = new Set(
						visit === 1 && params.trigger.done_items?.node === id
							? params.trigger.done_items.indexes
							: [],
					)
					const pending = items.map((_, index) => index).filter((index) => !done.has(index))
					yield* patchPosition((cur) => ({ ...cur, active_batch: { node: id, visit } }))
					const settle = (result: AutomationBatchResult) =>
						Effect.as(
							patchPosition((cur) => ({ ...cur, active_batch: null })),
							result,
						)
					for (;;) {
						// Each pass settles the items whose turns have ended, then starts the next ones.
						const running = yield* runStub.listBatchItems({
							node: id,
							visit,
							status: "running",
							limit: concurrency,
						})
						let oldest: number | undefined
						for (const item of running) {
							if (item.state.type !== "running") {
								continue
							}
							const { sessionId, turn, since } = item.state
							const nowMs = yield* Clock.currentTimeMillis
							const reply = yield* readSettledAgentTurn(
								SessionId.make(sessionId),
								turn,
								agent,
								timeoutSeconds,
								params.workspaceId,
								pieced ? { overdue: nowMs - since >= timeoutSeconds * 1000 } : undefined,
							)
							if (reply === undefined) {
								oldest = Math.min(oldest ?? since, since)
								continue
							}
							if (node.output_schema !== undefined && reply.exit === "done") {
								const run = yield* sessions.forSession(SessionId.make(sessionId)).getRun(turn)
								yield* runStub.putBatchItem(id, visit, {
									index: item.index,
									state: checkedBatchItem(sessionId, run?.output),
								})
								continue
							}
							yield* runStub.putBatchItem(id, visit, {
								index: item.index,
								state:
									reply.exit === "done"
										? {
												type: "done",
												sessionId,
												output: (reply.output ?? "").slice(0, MAX_WORKFLOW_AGENT_OUTPUT_LENGTH),
											}
										: {
												type: "failed",
												sessionId,
												errorType:
													reply.exit === "needs_action"
														? "workflow_batch_item_needs_action"
														: (reply.error?.type ?? "workflow_agent_error"),
												message:
													reply.exit === "needs_action"
														? "The item's Session stopped to wait for an action."
														: (reply.error?.message ?? "The agent did not finish the turn."),
											},
							})
						}
						const counts = yield* runStub.countBatchItems(id, visit)
						if (counts.started >= pending.length && counts.running === 0) {
							return yield* settle({
								exit: "out",
								output: { items: pending.length, done: counts.done, failed: counts.failed },
							})
						}
						const room = Math.max(0, concurrency - counts.running)
						let limited = false
						for (const index of pending.slice(counts.started, counts.started + room)) {
							const sessionId = SessionId.make(
								`${sessionPrefix}${visit === 1 ? "" : `_${visit}`}_${id}_${index}`,
							)
							let cancelled = false
							// a piece cut after it sent an item's turn, and before it kept it, gets that turn again
							const opened = yield* openAgentSession({
								workspaceId: params.workspaceId,
								automationId: params.automationId,
								runId: params.runId,
								rootRunId: params.rootRunId,
								...(params.isInlineBranch ? { branchId: params.runId } : {}),
								automationName: params.config.name,
								details: params.details,
								trigger: params.trigger,
								nodeId: id,
								node: agentNode,
								steps,
								candidateSessionId: sessionId,
								budgeted,
								itemPrompt: prompt(index),
								...(node.item_spend_limit_micro_usd === undefined
									? {}
									: { itemSpendLimit: node.item_spend_limit_micro_usd }),
								...(node.output_schema === undefined
									? {}
									: { itemOutputSchema: node.output_schema }),
								keepTurn: (sent) =>
									Effect.gen(function* () {
										const since = yield* Clock.currentTimeMillis
										yield* runStub.putBatchItem(id, visit, {
											index,
											state: {
												type: "running",
												sessionId: sent.session_id,
												turn: sent.turn,
												since,
											},
										})
										oldest = Math.min(oldest ?? since, since)
										cancelled = yield* stoppedByCancel(sent.session_id, sent.turn)
									}),
							})
							if (cancelled) {
								progress.parkedForWait = true
								return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
							}
							if (opened.opened) {
								continue
							}
							if (opened.error_type === ERROR_CODES.workspaceConcurrencyLimited) {
								limited = true
								break
							}
							if (opened.unrecoverable) {
								return yield* settle({
									exit: "error",
									error: { type: opened.error_type, message: opened.message },
								})
							}
							yield* runStub.putBatchItem(id, visit, {
								index,
								state: {
									type: "failed",
									sessionId: null,
									errorType: opened.error_type,
									message: opened.message,
								},
							})
						}
						if (pieced && (oldest !== undefined || limited)) {
							const nowMs = yield* Clock.currentTimeMillis
							yield* runStub.armDrive(agentTurnRingMs(nowMs - (oldest ?? nowMs)))
							progress.parkedForWait = true
							return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
						}
						if (limited && oldest === undefined) {
							yield* Effect.sleep(RUNNING_SLOT_POLL)
						}
					}
				}),
			agent: (id, node, steps, visit) =>
				Effect.gen(function* () {
					yield* markInFlight
					// a drive that took the run over reads the turn its last drive sent, if it sent one
					const sent = parseRunPosition((yield* runStub.getDetails()).position_json).active_session
					const resumed =
						sent?.node === id && sent.visit === visit && sent.agent !== undefined
							? {
									opened: true as const,
									session_id: SessionId.make(sent.session_id),
									turn: sent.turn,
									agent: sent.agent,
									since: sent.since,
									criteria: sent.criteria,
								}
							: undefined
					const sessionPrefix = params.isInlineBranch
						? `sess_${params.runId}`
						: params.trigger.session_id
					const candidateSessionId = SessionId.make(
						`${sessionPrefix}${visit === 1 ? "" : `_${visit}`}_${id}`,
					)
					const criteria = node.criteria
					const trace: Array<CriteriaAttemptRecord> = [...(resumed?.criteria ?? [])]
					let since = resumed?.since
					const keepTurn = Effect.fnUntraced(function* (sent: {
						readonly session_id: SessionId
						readonly turn: number
						readonly agent: { readonly id: string; readonly version: number }
					}) {
						const sentAt = yield* Clock.currentTimeMillis
						since = sentAt
						yield* patchPosition((cur) => ({
							...cur,
							active_session: {
								session_id: sent.session_id,
								turn: sent.turn,
								node: id,
								visit,
								agent: sent.agent,
								since: sentAt,
								...(trace.length === 0 ? {} : { criteria: trace }),
							},
						}))
						yield* stoppedByCancel(sent.session_id, sent.turn)
					})
					const opened =
						resumed ??
						(yield* openAgentSession({
							workspaceId: params.workspaceId,
							automationId: params.automationId,
							runId: params.runId,
							rootRunId: params.rootRunId,
							...(params.isInlineBranch ? { branchId: params.runId } : {}),
							automationName: params.config.name,
							details: params.details,
							trigger: params.trigger,
							nodeId: id,
							node,
							steps,
							candidateSessionId,
							budgeted,
							keepTurn,
						}))
					if (!opened.opened) {
						return {
							exit: "error" as const,
							error: { type: opened.error_type, message: opened.message },
						}
					}
					let turn = opened.turn
					const sessionId = opened.session_id
					if (since === undefined) {
						yield* keepTurn(opened)
					}
					for (;;) {
						const attempt = trace.length + 1
						const nowMs = yield* Clock.currentTimeMillis
						const sentAt = since ?? nowMs
						// in a piece driven inside the run's object, a step asks after its turn and
						// rings the object again while it runs
						const timeoutSeconds = node.timeout ?? 3600
						const pieced = (yield* LocalAutomationRun)?.runId === params.runId
						const reply = yield* readSettledAgentTurn(
							sessionId,
							turn,
							opened.agent,
							timeoutSeconds,
							params.workspaceId,
							pieced ? { overdue: nowMs - sentAt >= timeoutSeconds * 1000 } : undefined,
						)
						if (reply === undefined) {
							yield* runStub.armDrive(agentTurnRingMs(nowMs - sentAt))
							progress.parkedForWait = true
							return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
						}
						if (reply.exit !== "done" || criteria === undefined) {
							return {
								...reply,
								...(trace.length === 0 ? {} : { criteria: trace }),
							}
						}
						if (judgment === undefined) {
							return {
								...reply,
								exit: "error" as const,
								criteria: trace,
								error: {
									type: JUDGMENT_UNAVAILABLE,
									message: "This deployment has no decision model.",
								},
							}
						}
						let criteriaState = reply.output ?? ""
						let artifactMeta: CriteriaAttemptRecord["artifact"]
						if (criteria.source !== undefined) {
							const resources = Option.getOrUndefined(resourcesOpt)
							if (resources === undefined) {
								return {
									...reply,
									exit: "error" as const,
									criteria: trace,
									error: {
										type: "workflow_criteria_artifact_unavailable",
										message: "Artifact criteria are unavailable.",
									},
								}
							}
							if (
								!Schema.is(ResourceId)(criteria.source.artifact_id) ||
								!Schema.is(MessageText)(criteria.source.revision_prompt)
							) {
								return {
									...reply,
									exit: "error" as const,
									criteria: trace,
									error: {
										type: "workflow_criteria_artifact_invalid",
										message: "Render a valid Artifact ID and revision prompt for criteria.",
									},
								}
							}
							const readRes = yield* Effect.result(
								withRuntime(
									resources.execute({
										workspace_id: params.workspaceId,
										automation_id: params.automationId,
										run_id: params.runId,
										step: `${nodeVisitKey(id, visit)}/criteria/${attempt}`,
										request: criteriaArtifactRead(criteria.source),
									}),
								),
							)
							if (
								Result.isFailure(readRes) ||
								readRes.success.exit !== "out" ||
								!criteriaArtifactContent(readRes.success.output)
							) {
								return {
									...reply,
									exit: "error" as const,
									criteria: trace,
									error: {
										type: Result.isFailure(readRes)
											? readRes.failure.error_type
											: "workflow_criteria_artifact_missing",
										message: Result.isFailure(readRes)
											? readRes.failure.message
											: "The Artifact file for criteria is missing.",
									},
								}
							}
							if (
								utf8.encode(readRes.success.output.content).byteLength >
								MAX_AUTOMATION_DECISION_INPUT_BYTES
							) {
								return {
									...reply,
									exit: "error" as const,
									criteria: trace,
									error: {
										type: "workflow_criteria_artifact_too_large",
										message: "The Artifact file for criteria exceeds 64 KiB.",
									},
								}
							}
							criteriaState = readRes.success.output.content
							artifactMeta = {
								artifact_id: criteria.source.artifact_id,
								path: criteria.source.path,
								version: readRes.success.output.version,
							}
						}
						// another version of the Artifact is another question
						const criteriaKey = [
							nodeVisitKey(id, visit),
							"criteria",
							attempt,
							...(artifactMeta === undefined ? [] : [artifactMeta.version]),
						].join("/")
						const answer = yield* Effect.result(
							withRuntime(
								judgment.askMany(criteriaKey, {
									automation_id: params.automationId,
									run: params.trigger.run,
									node: id,
									model: DEFAULT_DECIDE_MODEL,
									state: criteriaState,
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
								exit: "error" as const,
								criteria: trace,
								error: { type: answer.failure.error_type, message: answer.failure.message },
							}
						}
						const reviewed = evaluateCriteriaAttempt(criteria, attempt, {
							...answer.success,
							...(artifactMeta === undefined ? {} : { artifact: artifactMeta }),
						})
						if (reviewed === null) {
							return {
								...reply,
								exit: "error" as const,
								criteria: trace,
								error: {
									type: "judgment_invalid",
									message: "The model did not return a probability for every criterion.",
								},
							}
						}
						trace.push(reviewed.trace)
						if (reviewed.revise.length === 0) {
							return { ...reply, criteria: trace }
						}
						if (attempt >= (criteria.max_attempts ?? 3)) {
							return { ...reply, exit: "not_met" as const, criteria: trace }
						}
						const revisionMessage = [
							criteria.source?.revision_prompt ??
								"Revise your previous reply to meet these checks.",
							...reviewed.revise,
						].join("\n")
						if (!Schema.is(MessageText)(revisionMessage)) {
							return {
								...reply,
								exit: "error" as const,
								criteria: trace,
								error: {
									type: "workflow_criteria_revision_invalid",
									message:
										"The rendered revision prompt and checks exceed the Session message limit.",
								},
							}
						}
						const sent = yield* whenRunningSlotFrees(
							outliveInterrupt(
								sessionRunner
									.sendUserMessage({
										session_id: sessionId,
										workspace_id: params.workspaceId,
										automationId: params.automationId,
										text: revisionMessage,
										event_id: `workflow-revision/${params.runId}/${nodeVisitKey(id, visit)}/${attempt}`,
									})
									.pipe(
										Effect.tap((result) =>
											result.status === "ok" && result.turn > turn
												? keepTurn({
														session_id: sessionId,
														turn: result.turn,
														agent: opened.agent,
													})
												: Effect.void,
										),
									),
							),
							(result) => result.status === "concurrency_limited",
							node.timeout ?? 3600,
						)
						if (sent.status === "concurrency_limited") {
							return {
								...reply,
								exit: "error" as const,
								criteria: trace,
								error: {
									type: ERROR_CODES.workspaceConcurrencyLimited,
									message: runningLimitMessage(sent.limit),
								},
							}
						}
						if (sent.status !== "ok" || sent.turn <= turn) {
							return {
								...reply,
								exit: "error" as const,
								criteria: trace,
								error: {
									type: "workflow_agent_revision_failed",
									message: "The agent session could not accept the revision.",
								},
							}
						}
						turn = sent.turn
					}
				}).pipe(
					Effect.tap((result) =>
						isWorkflowParked(result)
							? Effect.void
							: patchPosition((cur) => ({ ...cur, active_session: null })),
					),
				),
		} satisfies Pick<AutomationEffects<never>, "batch" | "agent">
	}
})
