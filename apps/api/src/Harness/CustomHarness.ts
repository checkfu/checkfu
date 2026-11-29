import type { DurableObjectState } from "@alchemy.run/cloudflare"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { boundToolEvents } from "@checkfu/domain/Session/ToolEventBounds"
import {
	CUSTOM_HARNESS_VERSION,
	CustomHarnessRequest,
	CustomHarnessResponse,
	MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES,
	MAX_CUSTOM_HARNESS_REQUEST_BYTES,
	MAX_CUSTOM_HARNESS_RESPONSE_BYTES,
	MAX_CUSTOM_HARNESS_TOOL_CALLS,
	MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH,
} from "@checkfu/sdk/CustomHarness"
import type { CustomHarnessToolResult } from "@checkfu/sdk/CustomHarness"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { answerOf } from "../OpenApi/OpenApiCall.ts"
import type { PiParkedCall, PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import type { WorkspaceToolResult } from "../Workspace/WorkspaceTools.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import type { HarnessTurnDriver } from "./HarnessTurn.ts"

export const CUSTOM_HARNESS_STEP_TIMEOUT_MS = 60_000
const RECOVERY_ALARM_DELAY_MS = 5000
const MAX_HISTORY_BYTES = 128 * 1024

type RawObject = DurableObjectState["Service"]["raw"]
type CustomHarnessStorage = Pick<RawObject["storage"], "setAlarm" | "sync"> & {
	readonly kv: Pick<RawObject["storage"]["kv"], "get" | "put">
}
type History = CustomHarnessRequest["history"]
type ToolCall = Extract<CustomHarnessResponse, { readonly type: "tool_call" }>
type CompletedTool = { readonly wire: CustomHarnessToolResult; readonly taskId?: number }

interface StepProgress {
	readonly prompt: Omit<CustomHarnessRequest, "step" | "tool_results">
	readonly results: ReadonlyArray<CompletedTool>
	readonly eventOffset: number
}

type Settled = { readonly status: "settled"; readonly outcome: PiTurnOutcome }
type Cursor =
	| { readonly status: "ready"; readonly progress: StepProgress }
	| { readonly status: "started" }
	| { readonly status: "sending"; readonly progress: StepProgress }
	| { readonly status: "tool"; readonly progress: StepProgress; readonly call: ToolCall }
	| {
			readonly status: "paused"
			readonly progress: StepProgress
			readonly call: ToolCall
			readonly action: PiParkedCall
	  }
	| Settled

interface CustomHarnessOptions {
	readonly ctx: {
		readonly id: Pick<RawObject["id"], "name">
		readonly storage: CustomHarnessStorage
	}
	readonly first: PiTurnRequest
	readonly tools: HarnessToolHost
	readonly endpoint: string
	readonly token: string
	readonly history: (request: PiTurnRequest) => History
	readonly send?: typeof fetch
}

const stringifyRequest = Schema.encodeSync(Schema.fromJsonString(CustomHarnessRequest))
const parseResponse = Schema.decodeUnknownOption(Schema.fromJsonString(CustomHarnessResponse), {
	onExcessProperty: "error",
})
const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)
const encoder = new TextEncoder()

const boundedHistory = (history: History): History => {
	const kept: Array<History[number]> = []
	let bytes = 0
	for (const exchange of history.slice(-MAX_CUSTOM_HARNESS_HISTORY_EXCHANGES).reverse()) {
		const bounded = {
			user: truncateText(exchange.user, MAX_MESSAGE_TEXT_LENGTH),
			assistant: truncateText(exchange.assistant, MAX_MESSAGE_TEXT_LENGTH),
		}
		bytes += encoder.encode(JSON.stringify(bounded)).byteLength + 1
		if (bytes > MAX_HISTORY_BYTES) {
			break
		}
		kept.push(bounded)
	}
	return kept.reverse()
}

const invalidResponse = failedHarnessTurn(
	"custom_harness_response_invalid",
	"The custom harness response did not match the turn protocol.",
)
const unavailable = failedHarnessTurn(
	"custom_harness_unavailable",
	"The custom harness request could not be completed.",
)
const requestLimit = failedHarnessTurn(
	"custom_harness_request_limit",
	"The custom harness request is too large.",
)

const requestBody = (progress: StepProgress): string | null => {
	const body = stringifyRequest({
		...progress.prompt,
		step: progress.results.length + 1,
		tool_results: progress.results.map(({ wire }) => wire),
	})
	return encoder.encode(body).byteLength > MAX_CUSTOM_HARNESS_REQUEST_BYTES ? null : body
}

const eventsOf = (turn: number, progress: StepProgress) => {
	const events = boundToolEvents(turn)
	for (const { wire, taskId } of progress.results.slice(progress.eventOffset)) {
		if (taskId === undefined) {
			continue
		}
		events.use({ id: wire.id, name: wire.name, input: wire.arguments })
		events.result({
			id: wire.id,
			task_id: taskId,
			content: [{ type: "text", text: wire.text }],
			is_error: wire.is_error,
			...(wire.truncated === undefined ? {} : { truncated: wire.truncated }),
		})
	}
	return events.events()
}

const postStep = async (
	options: Pick<CustomHarnessOptions, "endpoint" | "token" | "send">,
	body: string,
	signal: AbortSignal,
): Promise<CustomHarnessResponse | PiTurnOutcome> => {
	const timeout = new AbortController()
	const deadline = setTimeout(() => timeout.abort(), CUSTOM_HARNESS_STEP_TIMEOUT_MS)
	const stepSignal = AbortSignal.any([signal, timeout.signal])
	try {
		stepSignal.throwIfAborted()
		const send = options.send ?? fetch
		const response = await send(options.endpoint, {
			method: "POST",
			headers: {
				accept: "application/json",
				authorization: `Bearer ${options.token}`,
				"content-type": "application/json",
			},
			body,
			redirect: "manual",
			signal: stepSignal,
		})
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined)
			return unavailable
		}
		const answer = await answerOf(response, "POST", stepSignal, MAX_CUSTOM_HARNESS_RESPONSE_BYTES)
		return answer.ok
			? (Option.getOrUndefined(parseResponse(answer.body)) ?? invalidResponse)
			: invalidResponse
	} catch {
		if (signal.aborted) {
			return interruptedTurn
		}
		return timeout.signal.aborted
			? failedHarnessTurn("custom_harness_timeout", "The custom harness step timed out.")
			: unavailable
	} finally {
		clearTimeout(deadline)
	}
}

const toolResult = (call: ToolCall, result: WorkspaceToolResult): CustomHarnessToolResult => {
	const parts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
	const fullText = parts.join("\n")
	const text = truncateText(fullText, MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH)
	return {
		id: call.id,
		name: call.name,
		arguments: call.arguments,
		text,
		is_error: result.isError,
		...(text === fullText && parts.length === result.content.length ? {} : { truncated: true }),
	}
}

const attemptKey = (operationId: string) => `custom-attempt:${operationId}`

export const openCustomHarness = (options: CustomHarnessOptions): HarnessTurnDriver => {
	const { ctx, first, tools } = options
	const sessionId = ctx.id.name
	if (sessionId === undefined) {
		throw new Error("A session id is required.")
	}
	const { storage } = ctx
	const alarm = () => storage.setAlarm(Date.now() + RECOVERY_ALARM_DELAY_MS)

	return {
		submit: async () => {},
		settle: async (request, signal) => {
			const key = attemptKey(request.operationId)
			const read = () => storage.kv.get<Cursor>(key)
			const write = <State extends Cursor>(state: State) => {
				storage.kv.put(key, state)
				return state
			}
			const withEvents = (outcome: PiTurnOutcome, progress?: StepProgress): PiTurnOutcome => {
				const events = progress === undefined ? [] : eventsOf(request.turn, progress)
				return events.length === 0 ? outcome : { ...outcome, tool_events: events }
			}
			const finish = (outcome: PiTurnOutcome, progress?: StepProgress): PiTurnOutcome => {
				const current = read()
				return current?.status === "settled"
					? current.outcome
					: write({ status: "settled", outcome: withEvents(outcome, progress) }).outcome
			}
			const assertActive = () => {
				signal.throwIfAborted()
				if (read()?.status === "settled") {
					throw new Error("The custom harness turn has settled.")
				}
			}
			const ready = (progress: StepProgress): Cursor => {
				if (requestBody(progress) === null) {
					return { status: "settled", outcome: finish(requestLimit, progress) }
				}
				return write({ status: "ready", progress })
			}
			let cursor: Cursor | undefined = read()
			try {
				assertActive()
				if (cursor === undefined) {
					await alarm()
					assertActive()
					const declarations = await tools.list(request, signal)
					assertActive()
					cursor = ready({
						prompt: {
							version: CUSTOM_HARNESS_VERSION,
							session_id: sessionId,
							operation_id: request.operationId,
							model: first.modelId,
							system: first.system,
							...(request.systemContext === undefined
								? {}
								: { system_context: request.systemContext }),
							input: request.text,
							history: boundedHistory(options.history(request)),
							tools: declarations.map(({ name, description, parameters }) => ({
								name,
								description,
								parameters: decodeJsonObject(parameters),
							})),
						},
						results: [],
						eventOffset: 0,
					})
				}
				for (;;) {
					switch (cursor.status) {
						case "settled":
							return cursor.outcome
						case "started":
							return finish(interruptedTurn)
						case "sending":
							// The HTTP attempt may have taken effect before its acknowledgement was lost.
							return finish(interruptedTurn, cursor.progress)
						case "ready": {
							const progress: StepProgress = cursor.progress
							const body = requestBody(progress)
							if (body === null) {
								return finish(requestLimit, progress)
							}
							await alarm()
							assertActive()
							write({ status: "sending", progress })
							await storage.sync()
							assertActive()
							const response = await postStep(options, body, signal)
							assertActive()
							if ("ok" in response) {
								return finish(response, progress)
							}
							if (response.type === "error") {
								return finish(
									failedHarnessTurn(
										"custom_harness_turn_failed",
										"The custom harness could not complete the turn.",
									),
									progress,
								)
							}
							if (response.type === "reply") {
								return finish(
									{
										ok: true,
										reply: {
											thinking: null,
											text: response.text,
											input_tokens: 0,
											output_tokens: 0,
											...response.usage,
											stop_reason: { type: "end_turn" },
										},
									},
									progress,
								)
							}
							if (progress.results.length >= MAX_CUSTOM_HARNESS_TOOL_CALLS) {
								return finish(
									failedHarnessTurn(
										"custom_harness_tool_limit",
										"The custom harness reached its tool call limit.",
									),
									progress,
								)
							}
							if (
								!progress.prompt.tools.some(({ name }) => name === response.name) ||
								progress.results.some(({ wire }) => wire.id === response.id)
							) {
								return finish(
									failedHarnessTurn(
										"custom_harness_tool_denied",
										"The custom harness requested an unavailable or repeated tool call.",
									),
									progress,
								)
							}
							cursor = write({ status: "tool", progress, call: response })
							break
						}
						case "tool":
						case "paused": {
							const { call, progress } = cursor
							await alarm()
							await storage.sync()
							assertActive()
							const resolution = await tools.call(
								request,
								{ id: call.id, name: call.name, arguments: call.arguments },
								signal,
							)
							assertActive()
							if (resolution.kind === "paused") {
								const action = cursor.status === "paused" ? cursor.action : resolution.action
								if (
									action.tool_use_id !== resolution.action.tool_use_id ||
									action.awaits !== resolution.action.awaits
								) {
									return finish(
										failedHarnessTurn(
											"custom_harness_action_changed",
											"The pending tool action could not be recovered.",
										),
										progress,
									)
								}
								write({ status: "paused", progress, call, action })
								const paused = {
									ok: "paused" as const,
									calls: [action],
									model_usage: { input_tokens: 0, output_tokens: 0 },
								}
								return withEvents(paused, progress)
							}
							cursor = ready({
								...progress,
								eventOffset:
									cursor.status === "paused" ? progress.results.length : progress.eventOffset,
								results: [
									...progress.results,
									{
										wire: toolResult(call, resolution.result),
										...(resolution.managed || resolution.taskId === undefined
											? {}
											: { taskId: resolution.taskId }),
									},
								],
							})
							break
						}
					}
				}
			} catch {
				return signal.aborted
					? finish(interruptedTurn)
					: finish(unavailable, cursor && "progress" in cursor ? cursor.progress : undefined)
			}
		},
		abort: async (operationId) => {
			const key = attemptKey(operationId)
			if (storage.kv.get<Cursor>(key)?.status !== "settled") {
				storage.kv.put(key, { status: "settled", outcome: interruptedTurn } satisfies Settled)
			}
			return true
		},
		alarm: async () => {},
	}
}
