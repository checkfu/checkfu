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
import type { PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import type {
	WorkspaceTool,
	WorkspaceToolCall,
	WorkspaceToolResult,
} from "../Workspace/WorkspaceTools.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import type { HarnessTurnDriver } from "./HarnessTurn.ts"

export const CUSTOM_HARNESS_STEP_TIMEOUT_MS = 60_000
const RECOVERY_ALARM_DELAY_MS = 5000
const MAX_HISTORY_BYTES = 128 * 1024

type RawObject = DurableObjectState["Service"]["raw"]
type CustomHarnessStorage = Pick<RawObject["storage"], "setAlarm" | "sync"> & {
	readonly kv: Pick<RawObject["storage"]["kv"], "get" | "put">
}
type Attempt =
	| { readonly status: "started" }
	| { readonly status: "settled"; readonly outcome: PiTurnOutcome }
type History = CustomHarnessRequest["history"]

interface CustomHarnessOptions {
	readonly ctx: {
		readonly id: Pick<RawObject["id"], "name">
		readonly storage: CustomHarnessStorage
	}
	readonly first: PiTurnRequest
	readonly workspaceTools: ReadonlyArray<WorkspaceTool>
	readonly execute: (
		request: PiTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
	) => Promise<WorkspaceToolResult>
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

const postStep = async (
	options: Pick<CustomHarnessOptions, "endpoint" | "token" | "send">,
	request: CustomHarnessRequest,
	signal: AbortSignal,
): Promise<CustomHarnessResponse | PiTurnOutcome> => {
	const body = stringifyRequest(request)
	if (encoder.encode(body).byteLength > MAX_CUSTOM_HARNESS_REQUEST_BYTES) {
		return failedHarnessTurn(
			"custom_harness_request_limit",
			"The custom harness request is too large.",
		)
	}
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

const toolResult = (
	call: Extract<CustomHarnessResponse, { readonly type: "tool_call" }>,
	result: WorkspaceToolResult,
): CustomHarnessToolResult => {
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

export const openCustomHarness = (options: CustomHarnessOptions): HarnessTurnDriver => {
	const { ctx, first, workspaceTools } = options
	const sessionId = ctx.id.name
	if (sessionId === undefined) {
		throw new Error("A session id is required.")
	}
	const tools = workspaceTools.map(({ name, description, parameters }) => ({
		name,
		description,
		parameters: decodeJsonObject(parameters),
	}))
	const offered = new Set(tools.map(({ name }) => name))
	const { storage } = ctx
	const runSteps = async (
		request: PiTurnRequest,
		signal: AbortSignal,
		events: ReturnType<typeof boundToolEvents>,
	): Promise<PiTurnOutcome> => {
		const history = boundedHistory(options.history(request))
		const results: Array<CustomHarnessToolResult> = []
		const seen = new Set<string>()
		for (let step = 1; ; step++) {
			const response = await postStep(
				options,
				{
					version: CUSTOM_HARNESS_VERSION,
					session_id: sessionId,
					operation_id: request.operationId,
					step,
					model: first.modelId,
					system: first.system,
					...(request.systemContext === undefined ? {} : { system_context: request.systemContext }),
					input: request.text,
					history,
					tools,
					tool_results: results,
				},
				signal,
			)
			if ("ok" in response) {
				return response
			}
			switch (response.type) {
				case "error":
					return failedHarnessTurn(
						"custom_harness_turn_failed",
						"The custom harness could not complete the turn.",
					)
				case "reply":
					return {
						ok: true,
						reply: {
							thinking: null,
							text: response.text,
							input_tokens: 0,
							output_tokens: 0,
							...response.usage,
							stop_reason: { type: "end_turn" },
						},
					}
				case "tool_call": {
					if (step > MAX_CUSTOM_HARNESS_TOOL_CALLS) {
						return failedHarnessTurn(
							"custom_harness_tool_limit",
							"The custom harness reached its tool call limit.",
						)
					}
					if (!offered.has(response.name) || seen.has(response.id)) {
						return failedHarnessTurn(
							"custom_harness_tool_denied",
							"The custom harness requested an unavailable or repeated workspace call.",
						)
					}
					signal.throwIfAborted()
					seen.add(response.id)
					const call = { id: response.id, name: response.name, arguments: response.arguments }
					const result = toolResult(response, await options.execute(request, call, signal))
					results.push(result)
					events.use({ id: result.id, name: result.name, input: result.arguments })
					events.result({
						id: result.id,
						task_id: step,
						content: [{ type: "text", text: result.text }],
						is_error: result.is_error,
						...(result.truncated === undefined ? {} : { truncated: result.truncated }),
					})
					break
				}
			}
		}
	}

	return {
		// The coordinator calls settle with its turn-wide cancellation signal.
		submit: async () => {},
		settle: async (request, signal) => {
			const key = `custom-attempt:${request.operationId}`
			const recover = () => {
				const attempt = storage.kv.get<Attempt>(key)
				// A cold start cannot know whether the remote request or tool took effect.
				return attempt?.status === "started" ? interruptedTurn : attempt?.outcome
			}
			const previous = recover()
			if (previous !== undefined) {
				return previous
			}
			await storage.setAlarm(Date.now() + RECOVERY_ALARM_DELAY_MS)
			if (signal.aborted) {
				return interruptedTurn
			}
			const resumed = recover()
			if (resumed !== undefined) {
				return resumed
			}
			storage.kv.put(key, { status: "started" } satisfies Attempt)
			await storage.sync()
			const events = boundToolEvents(request.turn)
			const outcome = await runSteps(request, signal, events).catch(() => unavailable)
			const toolEvents = events.events()
			const result = signal.aborted ? interruptedTurn : outcome
			const receipt = toolEvents.length === 0 ? result : { ...result, tool_events: toolEvents }
			storage.kv.put(key, { status: "settled", outcome: receipt } satisfies Attempt)
			return receipt
		},
		abort: async () => true,
		alarm: async () => {},
	}
}
