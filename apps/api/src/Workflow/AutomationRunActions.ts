import type { RuntimeContext } from "alchemy/RuntimeContext"
import {
	WorkflowCode,
	WorkflowCodeRefused,
	WorkflowHttp,
	WorkflowHttpRefused,
	WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
	WorkflowModel,
	WorkflowModelRefused,
	WorkflowResourceRefused,
	WorkflowResources,
	WorkflowScriptDispatch,
	WorkflowTool,
	WorkflowToolRefused,
	retryWorkflowAction,
	workflowToolOutcomeUnconfirmed,
} from "@checkfu/domain/Automation"
import type {
	AutomationEffects,
	AutomationGraph,
	AutomationSessionPosition,
} from "@checkfu/domain/Automation"
import { MAX_AUTOMATION_STORED_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { makeWorkflowConsolidation } from "./WorkflowConsolidation.ts"
import type { AutomationClientService, AutomationStub } from "./AutomationClient.ts"
import {
	decodeSessionPositionJson,
	parseRunPosition,
	readAutomationUserState,
	commitAutomationUserState,
} from "./AutomationRunRecords.ts"
import type { StoredRunPosition } from "./AutomationRunRecords.ts"
import { changeSharedPosition } from "./AutomationRunDrive.ts"
import type { ExecuteGraphRunParams, RunDrive } from "./AutomationRunDrive.ts"
import type { RunUsage } from "./AutomationRunUsage.ts"

const utf8 = new TextEncoder()

/** The steps that do one thing and answer: a model, an HTTP request, a tool, a script or a resource. */
export const makeActionSteps = Effect.fnUntraced(function* ({
	automations,
	withRuntime,
}: {
	readonly automations: AutomationClientService
	readonly withRuntime: <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) => Effect.Effect<A, E>
}) {
	const modelOpt = yield* Effect.serviceOption(WorkflowModel)
	const httpOpt = yield* Effect.serviceOption(WorkflowHttp)
	const codeOpt = yield* Effect.serviceOption(WorkflowCode)
	const toolOpt = yield* Effect.serviceOption(WorkflowTool)
	const resourcesOpt = yield* Effect.serviceOption(WorkflowResources)
	const consolidateNotes = yield* makeWorkflowConsolidation

	return ({
		params,
		runStub,
		autoStub,
		graph,
		existingPos,
		drive: {
			outputStorage,
			keepOutput,
			cursorVisits,
			progress,
			patchPosition,
			markInFlight,
			dispatchOnce,
		},
		usage: { admitModelCall, recordModelCall, countLostRequest },
	}: {
		readonly params: ExecuteGraphRunParams
		readonly runStub: ReturnType<AutomationClientService["forRun"]>
		readonly autoStub: AutomationStub
		readonly graph: AutomationGraph
		readonly existingPos: StoredRunPosition
		readonly drive: RunDrive
		readonly usage: RunUsage
	}): Pick<
		AutomationEffects<never>,
		"consolidate" | "model" | "http" | "tool" | "code" | "resource"
	> => ({
		consolidate: (step, node) =>
			Effect.gen(function* () {
				const model = Option.getOrUndefined(modelOpt)
				if (model === undefined) {
					return yield* Effect.fail(
						WorkflowModelRefused.make({
							error_type: "workflow_model_unavailable",
							message: "Workflow model steps are unavailable.",
							unrecoverable: false,
						}),
					)
				}
				yield* markInFlight
				// Each chunk is its own metered model call; how far each Session was read is kept
				// with the notes, so a step taken up again goes on from there.
				const saved =
					existingPos.consolidation?.step === step ? existingPos.consolidation : undefined
				let asked = saved?.requests ?? 0
				const spent = {
					cost_micro_usd: saved?.cost_micro_usd ?? 0,
					unpriced: saved?.unpriced ?? false,
					input_tokens: saved?.input_tokens ?? 0,
					output_tokens: saved?.output_tokens ?? 0,
				}
				for (;;) {
					const lost = yield* countLostRequest(`${step}/request/${asked}`, node.model)
					if (!lost) {
						break
					}
					// Earlier receipts report unknown prices only in the run total.
					spent.unpriced ||= lost.previous?.unpriced ?? lost.unpriced_requests > 0
					if (lost.previous) {
						spent.cost_micro_usd += lost.previous.cost_micro_usd
						spent.input_tokens += lost.previous.input_tokens
						spent.output_tokens += lost.previous.output_tokens
					} else if (lost.stored !== true && lost.spent_micro_usd > 0) {
						return yield* Effect.fail(WORKFLOW_MODEL_OUTCOME_UNCONFIRMED)
					}
					asked++
				}
				// A charged request without a commit checkpoint cannot safely be sent again.
				if (
					spent.cost_micro_usd > (saved?.cost_micro_usd ?? 0) &&
					(node.max_cost_micro_usd === undefined || spent.cost_micro_usd < node.max_cost_micro_usd)
				) {
					return yield* Effect.fail(WORKFLOW_MODEL_OUTCOME_UNCONFIRMED)
				}
				const admitRequest = Effect.gen(function* () {
					const request = `${step}/request/${asked}`
					const admission = yield* Effect.mapError(admitModelCall, (refused) =>
						WorkflowModelRefused.make({ ...refused, unrecoverable: false }),
					)
					const marker = `${params.runId}/${request}`
					// an erased run takes no claim
					if (
						(yield* runStub.claimDispatch(marker)) ||
						!(yield* runStub.isDispatchClaimed(marker))
					) {
						asked += 1
						return { request, admission }
					}
					return yield* Effect.fail(WORKFLOW_MODEL_OUTCOME_UNCONFIRMED)
				})
				const complete = (prompt: string) =>
					Effect.gen(function* () {
						const { request, admission } = yield* admitRequest
						const outcome = yield* Effect.exit(
							withRuntime(
								model.complete({
									workspace_id: params.workspaceId,
									request: {
										model: node.model,
										provider_credential_id: node.provider_credential_id,
										prompt,
									},
								}),
							),
						)
						yield* recordModelCall(request, node.model, admission, outcome)
						const done = yield* Effect.mapError(outcome, ({ usage: _billed, ...refused }) =>
							WorkflowModelRefused.make(refused),
						)
						return {
							text: typeof done.output === "string" ? done.output : JSON.stringify(done.output),
							cost_micro_usd: done.cost_micro_usd ?? 0,
							unpriced: done.cost_micro_usd === undefined,
							input_tokens: done.input_tokens ?? 0,
							output_tokens: done.output_tokens ?? 0,
						}
					})
				const consolidated = yield* withRuntime(
					consolidateNotes({
						workspace_id: params.workspaceId,
						run_id: params.runId,
						saved,
						spent,
						checkpoint: (current) =>
							patchPosition((cur) => ({
								...cur,
								consolidation: { ...current, step, requests: asked },
							})),
						node,
						complete,
					}),
				)
				return {
					exit: consolidated.exit,
					output: consolidated.output,
					input_tokens: consolidated.input_tokens,
					output_tokens: consolidated.output_tokens,
				}
			}),
		model: (step, request) =>
			Effect.gen(function* () {
				const model = Option.getOrUndefined(modelOpt)
				if (model === undefined) {
					return yield* Effect.fail(
						WorkflowModelRefused.make({
							error_type: "workflow_model_unavailable",
							message: "Workflow model steps are unavailable.",
							unrecoverable: false,
						}),
					)
				}
				if (yield* countLostRequest(step, request.model)) {
					return yield* Effect.fail(WORKFLOW_MODEL_OUTCOME_UNCONFIRMED)
				}
				const admission = yield* Effect.mapError(admitModelCall, (refused) =>
					WorkflowModelRefused.make({ ...refused, unrecoverable: false }),
				)
				yield* markInFlight
				const outcome = yield* Effect.exit(
					dispatchOnce(
						step,
						withRuntime(
							model.complete({
								workspace_id: params.workspaceId,
								request,
							}),
						),
						WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
					),
				)
				yield* recordModelCall(step, request.model, admission, outcome)
				const completed = yield* Effect.mapError(
					outcome,
					({ usage: _billed, ...refused }) => refused,
				)
				if (outputStorage === undefined) {
					return completed
				}
				return {
					...(yield* keepOutput(step, completed.output)),
					...(completed.input_tokens === undefined ? {} : { input_tokens: completed.input_tokens }),
					...(completed.output_tokens === undefined
						? {}
						: { output_tokens: completed.output_tokens }),
				}
			}),
		http: (id, request) =>
			Effect.gen(function* () {
				const http = Option.getOrUndefined(httpOpt)
				if (http === undefined) {
					return yield* Effect.fail(
						WorkflowHttpRefused.make({
							error_type: "http_unavailable",
							message: "HTTP workflow actions are unavailable on this deployment.",
							unrecoverable: false,
						}),
					)
				}
				const { retry, ...req } = request
				const sendOnce = (attemptId: string) =>
					withRuntime(
						http.send({
							call_id: `${params.runId}/${attemptId}`,
							workspace_id: params.workspaceId,
							request: req,
							...(outputStorage === undefined ? {} : { large_outputs: true as const }),
						}),
					).pipe(Effect.map(({ output }) => output))
				const canRetry = req.method === "GET" || req.method === "HEAD"
				yield* markInFlight
				const result =
					retry !== undefined && canRetry
						? yield* retryWorkflowAction(
								retry,
								(attempt) => sendOnce(`${id}/attempt-${attempt}`),
								(_attempt, seconds) => Effect.sleep(Duration.seconds(seconds)),
							)
						: {
								output: yield* canRetry
									? sendOnce(id)
									: dispatchOnce(
											id,
											sendOnce(id),
											WorkflowHttpRefused.make({
												error_type: "http_outcome_unconfirmed",
												message:
													"Check the HTTP destination to confirm whether the previous request took effect.",
												unrecoverable: false,
											}),
										),
							}
				return { ...result, ...(yield* keepOutput(id, result.output)) }
			}),
		tool: (id, request) =>
			Effect.gen(function* () {
				const tool = Option.getOrUndefined(toolOpt)
				if (tool === undefined) {
					return yield* Effect.fail(
						WorkflowToolRefused.make({
							error_type: "tool_unavailable",
							message: "Workflow tools are unavailable on this deployment.",
							unrecoverable: false,
						}),
					)
				}
				const { retry, ...req } = request
				const callOnce = (attemptId: string) =>
					withRuntime(
						tool.call({
							call_id: `${params.runId}/${attemptId}`,
							workspace_id: params.workspaceId,
							request: req,
							...(outputStorage === undefined ? {} : { large_outputs: true as const }),
						}),
					).pipe(Effect.map(({ output }) => output))
				yield* markInFlight
				const result =
					retry !== undefined && req.idempotent === true
						? yield* retryWorkflowAction(
								retry,
								(attempt) => callOnce(`${id}/attempt-${attempt}`),
								(_attempt, seconds) => Effect.sleep(Duration.seconds(seconds)),
							)
						: {
								output: yield* req.idempotent === true
									? callOnce(id)
									: dispatchOnce(id, callOnce(id), workflowToolOutcomeUnconfirmed),
							}
				return { ...result, ...(yield* keepOutput(id, result.output)) }
			}),
		code: (id, request) =>
			Effect.gen(function* () {
				const code = Option.getOrUndefined(codeOpt)
				if (code === undefined) {
					return yield* Effect.fail(
						WorkflowCodeRefused.make({
							error_type: "code_unavailable",
							message: "The workflow script sandbox is unavailable.",
							unrecoverable: false,
						}),
					)
				}
				const currentState = yield* readAutomationUserState(autoStub)
				const call_id = `${params.runId}/${id}`
				const kept = existingPos.script_result
				let script = kept?.call_id === call_id ? kept : undefined
				if (script === undefined) {
					const execute = code.run({
						call_id,
						workspace_id: params.workspaceId,
						request: {
							...request,
							state: currentState.values,
							...(outputStorage === undefined ? {} : { large_outputs: true as const }),
						},
					})
					// A script's first non-idempotent tool call claims this marker, so a script
					// restarted after a Worker crash reports its writes as unconfirmed.
					const marker = `${call_id}/script-writes`
					yield* markInFlight
					const { output, ...answered } = yield* withRuntime(
						Object.keys(request.tools ?? {}).length === 0
							? execute
							: execute.pipe(
									Effect.provideService(WorkflowScriptDispatch, {
										claimed: runStub.isDispatchClaimed(marker),
										claim: runStub.claimDispatch(marker),
									}),
								),
					)
					const compacted =
						outputStorage === undefined ? { output } : yield* outputStorage.compact(id, output)
					const answer = {
						call_id,
						revision: currentState.revision,
						result: { ...answered, ...compacted },
					}
					if (answered.state_writes !== undefined) {
						yield* patchPosition((cur) => ({ ...cur, script_result: answer }))
					}
					script = answer
				}
				const { output = null, stored_output, ...result } = script.result
				const writes = result.state_writes
				if (
					writes !== undefined &&
					(Object.keys(writes.set).length > 0 || writes.delete.length > 0)
				) {
					const nextMap = new Map(Object.entries(currentState.values))
					for (const deleted of writes.delete) {
						nextMap.delete(deleted)
					}
					for (const [key, value] of Object.entries(writes.set)) {
						nextMap.set(key, value)
					}
					const committed = yield* commitAutomationUserState(
						autoStub,
						call_id,
						script.revision,
						Object.fromEntries(nextMap),
					)
					if (!committed.ok) {
						return yield* Effect.fail(
							WorkflowCodeRefused.make({
								error_type:
									committed.reason === "over_budget" ? "code_state_limit" : "code_state_conflict",
								message:
									committed.reason === "over_budget"
										? "Automation state exceeds 32 keys or 64 KiB, or has an invalid key."
										: "Automation state changed while the script was running.",
								unrecoverable: false,
								...(result.script_calls === undefined ? {} : { script_calls: result.script_calls }),
							}),
						)
					}
				}
				if (outputStorage === undefined || stored_output === undefined) {
					return { ...result, output }
				}
				progress.anyStoredOutputs = true
				return { ...result, ...(yield* outputStorage.restore({ stored_output })) }
			}),
		resource: (nodeId, step, request) =>
			Effect.gen(function* () {
				const resources = Option.getOrUndefined(resourcesOpt)
				if (resources === undefined) {
					return yield* Effect.fail(
						WorkflowResourceRefused.make({
							error_type: "workflow_resource_unavailable",
							message: "Workflow resource steps are unavailable.",
							unrecoverable: false,
						}),
					)
				}
				const cursorKey =
					request.type === "sessions"
						? JSON.stringify([nodeId, request.agent_id, request.status ?? null])
						: null
				// The run stages its cursor moves and the Automation keeps them only if the run
				// does not fail, so a failed run leaves the same Sessions for the next one.
				const cursorRun = automations.forRun(params.rootRunId)
				const cursorVisit = `${params.runId}/${
					graph.nodes[nodeId]?.type === "each" ? step.slice(0, step.lastIndexOf("/")) : step
				}`
				const begun = cursorVisits.has(`${cursorVisit} ${cursorKey}`)
				cursorVisits.add(`${cursorVisit} ${cursorKey}`)
				const stagedPosition =
					cursorKey === null
						? undefined
						: parseRunPosition((yield* cursorRun.getDetails()).position_json)
				const start =
					cursorKey === null ? undefined : stagedPosition?.session_cursor_starts?.[cursorKey]
				const takenUpAgain = !begun && start?.step === cursorVisit
				const staged = takenUpAgain
					? (start.position ?? undefined)
					: cursorKey === null
						? undefined
						: stagedPosition?.session_cursors?.[cursorKey]
				const rawPosition =
					cursorKey === null || takenUpAgain || staged !== undefined
						? null
						: yield* autoStub.getSessionCursor(cursorKey)
				const previousPosition: AutomationSessionPosition | undefined =
					staged ??
					(rawPosition === null || rawPosition === ""
						? undefined
						: Option.getOrUndefined(decodeSessionPositionJson(rawPosition)))
				// A read that fails this time must not leave the cursor where the cut one moved it.
				if (cursorKey !== null && takenUpAgain) {
					yield* changeSharedPosition(cursorRun, (current) => {
						const { [cursorKey]: _moved, ...others } = current.session_cursors ?? {}
						return {
							...current,
							session_cursors: {
								...others,
								...(previousPosition === undefined ? {} : { [cursorKey]: previousPosition }),
							},
						}
					})
				}
				const execute = withRuntime(
					resources.execute({
						workspace_id: params.workspaceId,
						automation_id: params.automationId,
						run_id: params.runId,
						step,
						request,
						...(previousPosition === undefined ? {} : { position: previousPosition }),
					}),
				)
				yield* markInFlight
				const res = yield* (request.type === "file" && request.action === "write") ||
				(request.type === "memory" && request.action !== "read")
					? dispatchOnce(
							step,
							execute,
							WorkflowResourceRefused.make({
								error_type: "workflow_resource_write_unconfirmed",
								message: "Check the resource to confirm whether the previous write took effect.",
								unrecoverable: false,
							}),
						)
					: execute
				const bytes = utf8.encode(JSON.stringify(res.output)).byteLength
				if (bytes > MAX_AUTOMATION_STORED_OUTPUT_BYTES) {
					return yield* Effect.fail(
						WorkflowResourceRefused.make({
							error_type: "workflow_resource_output_too_large",
							message: "The resource step result exceeds 256 KiB.",
							unrecoverable: false,
						}),
					)
				}
				if (cursorKey !== null && res.position !== undefined) {
					const moved = res.position
					yield* changeSharedPosition(cursorRun, (current) => ({
						...current,
						session_cursors: { ...current.session_cursors, [cursorKey]: moved },
						session_cursor_bases: {
							[cursorKey]: start?.position ? JSON.stringify(start.position) : rawPosition,
							...current.session_cursor_bases,
						},
						session_cursor_starts: {
							...current.session_cursor_starts,
							...(begun && start?.step === cursorVisit
								? {}
								: { [cursorKey]: { step: cursorVisit, position: previousPosition ?? null } }),
						},
					}))
				}
				return { exit: res.exit, ...(yield* keepOutput(step, res.output)) }
			}),
	})
})
