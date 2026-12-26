import {
	WorkflowCode,
	WorkflowCodeRefused,
	WorkflowScriptDispatch,
	retryWorkflowAction,
	workflowToolOutcomeUnconfirmed,
} from "@checkfu/domain/Automation"
import type { WorkflowCodeRequest } from "@checkfu/domain/Automation"
import {
	AutomationActionAttempt,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	DEFAULT_AUTOMATION_SCRIPT_CALLS,
	MAX_AUTOMATION_SCRIPT_TOOL_OUTPUT_BYTES,
	MAX_AUTOMATION_SCRIPT_INPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import type { AutomationScriptCall, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { codemodeSandboxes } from "../Pi/PiCodemode.ts"
import type { SandboxWorkflowCall } from "../Pi/PiCodemode.ts"
import { placement, placedStub } from "../Placement.ts"
import { makeAutomationTool } from "./AutomationTool.ts"

const utf8 = new TextEncoder()
const isArguments = Schema.is(Schema.JsonObject)
const isAttemptTrace = Schema.is(Schema.Array(AutomationActionAttempt))

const messages = {
	code_unavailable: "The workflow script sandbox is unavailable.",
	code_timeout: "The workflow script timed out.",
	code_failed: "The workflow script could not complete.",
	code_result_invalid: "The script must return a JSON value.",
	code_state_invalid: "The script must store JSON values under string keys.",
	code_result_too_large: "The script result exceeds its size limit.",
	code_call_limit: "The script exceeded its tool call limit.",
	code_tool_result_too_large: "The script tool result exceeds 256 KiB.",
	code_tool_arguments_invalid: "A script tool takes a JSON object as its argument.",
	code_tool_unavailable: "The script tool was not declared.",
	tool_outcome_unconfirmed: workflowToolOutcomeUnconfirmed.message,
} as const

type CodeError = keyof typeof messages

const refusal = (
	error_type: CodeError,
	calls: ReadonlyArray<AutomationScriptCall> = [],
	thrown?: string,
) =>
	WorkflowCodeRefused.make({
		error_type,
		// a script that threw says what it threw: its author can do nothing with less
		message:
			thrown === undefined || thrown === ""
				? messages[error_type]
				: `The workflow script threw: ${thrown}`,
		unrecoverable: false,
		...(calls.length === 0 ? {} : { script_calls: calls }),
	})

const makeScriptCalls = Effect.fnUntraced(function* (
	toolAdapter: ReturnType<typeof makeAutomationTool>,
	call_id: string,
	workspace_id: WorkspaceId,
	request: WorkflowCodeRequest,
	scope: Scope.Scope,
) {
	const tools = request.tools ?? {}
	const maxCalls = request.max_calls ?? DEFAULT_AUTOMATION_SCRIPT_CALLS
	const dispatch = yield* WorkflowScriptDispatch
	if (dispatch === null) {
		return yield* Effect.fail(refusal("code_unavailable"))
	}
	if (yield* dispatch.claimed) {
		return yield* Effect.fail(refusal("tool_outcome_unconfirmed"))
	}
	const mayWrite = yield* Effect.cached(dispatch.claim)
	const dispatched = new Set<number>()
	const trace = new Map<number, AutomationScriptCall>()
	let limit: CodeError | undefined

	const callTool = Effect.fnUntraced(function* (name: string, args: unknown, call: number) {
		const tool = Object.hasOwn(tools, name) ? tools[name] : undefined
		if (tool === undefined) {
			return yield* Effect.fail(refusal("code_tool_unavailable"))
		}
		if (!isArguments(args)) {
			return yield* Effect.fail(refusal("code_tool_arguments_invalid"))
		}
		if (tool.idempotent !== true && !(yield* mayWrite)) {
			return yield* Effect.fail(refusal("tool_outcome_unconfirmed"))
		}
		const send = (callId: string) =>
			toolAdapter.call({
				call_id: callId,
				workspace_id,
				request: {
					target: tool.target,
					vault_id: tool.vault_id,
					credential_id: tool.credential_id,
					arguments: args,
				},
			})
		const callId = `${call_id}/${call}`
		return yield* tool.retry === undefined || tool.idempotent !== true
			? send(callId)
			: retryWorkflowAction(
					tool.retry,
					(attempt) => Effect.map(send(`${callId}/attempt-${attempt}`), ({ output }) => output),
					(_attempt, seconds) => Effect.sleep(seconds * 1000),
				)
	})
	const invoke = Effect.fnUntraced(function* (tool: string, args: unknown, call: number) {
		if (!Number.isSafeInteger(call) || call < 1 || call > maxCalls || dispatched.has(call)) {
			limit = "code_call_limit"
			return { ok: false as const, message: messages[limit] }
		}
		dispatched.add(call)
		const startedAt = yield* Clock.currentTimeMillis
		trace.set(call, { tool, call, duration_ms: 0, error_type: "tool_outcome_unconfirmed" })
		const result = yield* Effect.result(callTool(tool, args, call))
		const duration_ms = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt)
		if (Result.isSuccess(result)) {
			const attempts =
				"attempts" in result.success && isAttemptTrace(result.success.attempts)
					? result.success.attempts
					: undefined
			trace.set(call, { tool, call, duration_ms, ...(attempts === undefined ? {} : { attempts }) })
			return { ok: true as const, value: result.success.output }
		}
		const { error_type, message } = result.failure
		if (error_type === "tool_result_too_large") {
			limit ??= "code_tool_result_too_large"
		}
		const attempts =
			"attempts" in result.failure && isAttemptTrace(result.failure.attempts)
				? result.failure.attempts
				: undefined
		trace.set(call, {
			tool,
			call,
			duration_ms,
			error_type,
			...(attempts === undefined ? {} : { attempts }),
		})
		return { ok: false as const, message }
	})
	const run = Effect.runPromiseWith(yield* Effect.context<RuntimeContext>())
	const call: SandboxWorkflowCall = (name, args, ordinal) =>
		run(Effect.forkIn(invoke(name, args, ordinal), scope).pipe(Effect.flatMap(Fiber.join)))
	return {
		call,
		trace: () => Array.from(trace.values()).toSorted((a, b) => a.call - b.call),
		limit: () => limit,
	}
})

export const AutomationCodeLive = WorkflowCode.toLayer(
	Effect.gen(function* () {
		const where = yield* Effect.orDie(placement)
		const runtime = yield* Cloudflare.Worker
		const sandboxFor = placedStub(yield* codemodeSandboxes, where)
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		const toolAdapter = makeAutomationTool(
			harness,
			yield* makeWorkspaceCredentialCheck,
			MAX_AUTOMATION_SCRIPT_TOOL_OUTPUT_BYTES,
		)
		return {
			run: Effect.fn(
				function* ({ call_id, workspace_id, request }) {
					const input = JSON.stringify(request.input)
					const inputLimit =
						request.large_outputs === true
							? MAX_AUTOMATION_SCRIPT_INPUT_BYTES
							: MAX_AUTOMATION_DECISION_INPUT_BYTES
					const inputBytes = utf8.encode(input).length
					if (inputBytes > inputLimit) {
						return yield* Effect.fail(
							WorkflowCodeRefused.make({
								error_type: "code_input_too_large",
								message: `The script's input is ${inputBytes} bytes; the most is ${inputLimit}. The delivery and the outputs of all earlier steps count together. Return less from an earlier step.`,
								unrecoverable: false,
							}),
						)
					}
					const tools = Object.keys(request.tools ?? {})
					const scope = yield* Scope.Scope
					const calls =
						tools.length === 0
							? undefined
							: yield* makeScriptCalls(toolAdapter, call_id, workspace_id, request, scope)
					const outcome = yield* sandboxFor(call_id)
						.executeWorkflow(
							{
								input,
								script: request.script,
								timeout: request.timeout,
								...(request.large_outputs === true ? { large_outputs: true as const } : {}),
								...(calls === undefined ? {} : { tools }),
								...(request.state === undefined ? {} : { state: request.state }),
							},
							calls?.call,
						)
						.pipe(
							Effect.mapError(() => refusal("code_unavailable", calls?.trace())),
							Effect.timeoutOrElse({
								duration: request.timeout * 1000,
								orElse: () =>
									Effect.fail(refusal(calls?.limit() ?? "code_timeout", calls?.trace())),
							}),
						)
					const script_calls = calls?.trace() ?? []
					const limit = calls?.limit()
					if (limit !== undefined) {
						return yield* Effect.fail(refusal(limit, script_calls))
					}
					if (
						(calls !== undefined && outcome.script_tools_supported !== true) ||
						(request.state !== undefined && outcome.automation_state_supported !== true)
					) {
						return yield* Effect.fail(refusal("code_unavailable", script_calls))
					}
					return "error" in outcome
						? yield* Effect.fail(
								refusal(
									outcome.error,
									script_calls,
									outcome.error === "code_failed" ? outcome.thrown : undefined,
								),
							)
						: {
								output: outcome.output,
								...(script_calls.length === 0 ? {} : { script_calls }),
								...(outcome.state_writes === undefined
									? {}
									: { state_writes: outcome.state_writes }),
							}
				},
				Effect.scoped,
				Effect.provideService(RuntimeContext, runtime),
			),
		}
	}),
)
