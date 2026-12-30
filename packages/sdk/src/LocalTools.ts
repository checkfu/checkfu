import type { SessionToolChannel, SessionTransportOptions } from "./SessionSocket.ts"
import { isAPIStatusError } from "./ErrorClasses.ts"
import { droppedMessages } from "./DroppedMessages.ts"
import { ERROR_CODES } from "./ErrorCodes.ts"
import type {
	JsonRequiresActionStopReason,
	JsonStopReason,
	JsonValue,
} from "./generated/FetchBindings.ts"
import { parseJsonAs } from "./JsonParse.ts"
import { MAX_CUSTOM_TOOL_RESULT_LENGTH } from "./Limits.ts"
import { generateIdempotencyKey } from "./PromiseTransport.ts"
import { startsQueuedTurn } from "./SessionFold.ts"

export type LocalToolJsonPrimitive = string | number | boolean | null
export type LocalToolJsonValue =
	| LocalToolJsonPrimitive
	| ReadonlyArray<LocalToolJsonValue>
	| { readonly [key: string]: LocalToolJsonValue | undefined }
export type LocalToolJsonObject = { readonly [key: string]: LocalToolJsonValue | undefined }

export const isLocalToolJsonObject = (
	value: LocalToolJsonValue | undefined,
): value is LocalToolJsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export interface LocalToolContext {
	readonly sessionId: string
	readonly callId: string
	readonly signal?: AbortSignal | undefined
}

export interface LocalToolDefinition<
	TInput = LocalToolJsonValue,
	TResult extends LocalToolJsonValue = LocalToolJsonValue,
> {
	readonly name: string
	readonly description: string
	readonly inputSchema: LocalToolJsonObject
	readonly parse?: (input: LocalToolJsonValue) => TInput
	readonly execute: (input: TInput, ctx: LocalToolContext) => Promise<TResult> | TResult
}

export interface ParsedLocalToolDefinition<
	TInput,
	TResult extends LocalToolJsonValue = LocalToolJsonValue,
> {
	readonly name: string
	readonly description: string
	readonly inputSchema: LocalToolJsonObject
	readonly parse: (input: LocalToolJsonValue) => TInput
	readonly execute: (input: TInput, ctx: LocalToolContext) => Promise<TResult> | TResult
}

export interface RawLocalToolDefinition<TResult extends LocalToolJsonValue = LocalToolJsonValue> {
	readonly name: string
	readonly description: string
	readonly inputSchema: LocalToolJsonObject
	readonly parse?: undefined
	readonly execute: (input: LocalToolJsonValue, ctx: LocalToolContext) => Promise<TResult> | TResult
}

export interface ErasedLocalToolDefinition {
	readonly name: string
	readonly description: string
	readonly inputSchema: { readonly [key: string]: JsonValue }
	readonly execute: (
		input: LocalToolJsonValue,
		ctx: LocalToolContext,
	) => Promise<LocalToolJsonValue> | LocalToolJsonValue
}

type RunnableLocalTool = Omit<ErasedLocalToolDefinition, "inputSchema"> & {
	readonly inputSchema: LocalToolJsonObject
}

/**
 * A tool that runs in this process. The model sees it only when the session's agent declares it, so
 * give the agent the same name, description and schema as a `custom` tool.
 * Fields of the schema that are `undefined` are left out.
 */
export const defineTool = <
	TInput = LocalToolJsonValue,
	TResult extends LocalToolJsonValue = LocalToolJsonValue,
>(
	definition: RawLocalToolDefinition<TResult> | ParsedLocalToolDefinition<TInput, TResult>,
): ErasedLocalToolDefinition => {
	if (definition.name.trim().length === 0) {
		throw new Error("defineTool requires a non-empty tool name.")
	}
	const inputSchema = parseJsonAs<ErasedLocalToolDefinition["inputSchema"]>(
		JSON.stringify(definition.inputSchema),
	)
	if (definition.parse !== undefined) {
		const { parse, execute } = definition
		return {
			name: definition.name,
			description: definition.description,
			inputSchema,
			execute: (input, ctx) => execute(parse(input), ctx),
		}
	}
	const { execute } = definition
	return {
		name: definition.name,
		description: definition.description,
		inputSchema,
		execute: (input, ctx) => execute(input, ctx),
	}
}

export interface LocalToolContentBlock {
	readonly type: string
	readonly text?: string
}

export interface LocalToolEvent {
	readonly id?: string
	readonly seq?: number
	readonly turn?: number
	readonly cancelled_event_id?: string
	readonly steered_event_id?: string
	readonly requeued_event_id?: string
	readonly type: string
	readonly name?: string
	readonly input?: LocalToolJsonValue
	readonly tool_use_id?: string
	readonly custom_tool_use_id?: string
	/** Set on an `agent.custom_tool_use` that asks a person for the input this MCP server needs. */
	readonly mcp_server_name?: string
	readonly content?: ReadonlyArray<LocalToolContentBlock>
	readonly stop_reason?: { readonly type: string; readonly event_ids?: ReadonlyArray<string> }
	readonly interrupted?: boolean
	readonly truncated?: true
	readonly error?: { readonly type: string; readonly message?: string }
}

export type LocalToolOutgoingEvent =
	| {
			readonly type: "user.message"
			readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
	  }
	| {
			/** Set when the result may be sent twice, so the API records it once. */
			readonly id?: string
			readonly type: "user.custom_tool_result"
			readonly custom_tool_use_id: string
			readonly is_error: boolean
			readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
	  }

export interface StreamedSessionEvent {
	readonly type?: unknown
	readonly id?: unknown
	readonly seq?: unknown
	readonly turn?: unknown
	readonly cancelled_event_id?: unknown
	readonly steered_event_id?: unknown
	readonly requeued_event_id?: unknown
	readonly name?: unknown
	readonly input?: unknown
	readonly tool_use_id?: unknown
	readonly custom_tool_use_id?: unknown
	readonly mcp_server_name?: unknown
	readonly content?: unknown
	readonly stop_reason?: unknown
	readonly interrupted?: unknown
	readonly truncated?: unknown
	readonly error?: unknown
}

export interface LocalToolSessionClient {
	readonly sessions: {
		readonly events: {
			readonly list: (
				sessionId: string,
				params: { readonly limit: number; readonly order: "desc" },
				options?: { readonly signal?: AbortSignal | undefined },
			) => PromiseLike<{ readonly data: ReadonlyArray<StreamedSessionEvent> }>
			readonly send: (
				sessionId: string,
				params: { readonly events: ReadonlyArray<LocalToolOutgoingEvent> },
				options?: { readonly signal?: AbortSignal | undefined },
			) => PromiseLike<object>
			readonly stream: (
				sessionId: string,
				params: { readonly after?: number },
				options: SessionTransportOptions & { readonly signal?: AbortSignal },
			) => AsyncIterable<StreamedSessionEvent>
		}
	}
}

export interface LocalToolRunRecord {
	readonly callId: string
	readonly toolName: string
	readonly isError: boolean
	readonly output: string
}

export interface RunWithLocalToolsResult {
	readonly text: string
	/** Why the run ended. A newer server may send a reason this version does not name. */
	readonly stopReason:
		| JsonStopReason["type"]
		| JsonRequiresActionStopReason["type"]
		| "terminated"
		| "archived"
		| (string & {})
	/**
	 * True when an interrupt ended the turn. Its `stopReason` is `end_turn`, as after a reply. Left out
	 * otherwise, and by a server that does not send it yet.
	 */
	readonly interrupted?: true
	/** True when the model reached its output limit while writing the returned answer. */
	readonly truncated?: true
	readonly toolRuns: ReadonlyArray<LocalToolRunRecord>
	/** The calls the turn still waits for when `stopReason` is `requires_action`. */
	readonly pendingIds: ReadonlyArray<string>
	readonly events: ReadonlyArray<LocalToolEvent>
}

const clipToolResult = (text: string): string => {
	if (text.length <= MAX_CUSTOM_TOOL_RESULT_LENGTH) {
		return text
	}
	const marker = `\n[Cut: the tool returned ${text.length} characters]`
	return text.slice(0, MAX_CUSTOM_TOOL_RESULT_LENGTH - marker.length).toWellFormed() + marker
}

const stringifyToolResult = (value: LocalToolJsonValue | undefined): string => {
	if (typeof value === "string") {
		return value
	}
	try {
		return JSON.stringify(value) ?? ""
	} catch {
		return String(value)
	}
}

const eventDedupeKey = (event: LocalToolEvent): string | undefined => {
	if (event.id !== undefined) {
		return event.id
	}
	if (event.seq !== undefined) {
		return `${event.seq}:${event.type}`
	}
	if (event.tool_use_id !== undefined) {
		return `${event.type}:${event.tool_use_id}`
	}
	if (event.custom_tool_use_id !== undefined) {
		return `${event.type}:${event.custom_tool_use_id}`
	}
	return undefined
}

const customToolCallId = (event: LocalToolEvent): string | undefined =>
	typeof event.tool_use_id === "string"
		? event.tool_use_id
		: typeof event.id === "string"
			? event.id
			: undefined

const isJsonValue = (value: unknown): value is LocalToolJsonValue =>
	value === null ||
	typeof value === "string" ||
	typeof value === "number" ||
	typeof value === "boolean" ||
	(Array.isArray(value) && value.every(isJsonValue)) ||
	(typeof value === "object" &&
		!Array.isArray(value) &&
		Object.values(value).every((entry) => entry === undefined || isJsonValue(entry)))

const textOf = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined

const readContent = (value: unknown): ReadonlyArray<LocalToolContentBlock> | undefined =>
	Array.isArray(value)
		? value.flatMap((block: unknown) =>
				typeof block === "object" &&
				block !== null &&
				"type" in block &&
				typeof block.type === "string"
					? [
							{
								type: block.type,
								...("text" in block && typeof block.text === "string" ? { text: block.text } : {}),
							},
						]
					: [],
			)
		: undefined

const readMessageReceipt = (response: unknown) => {
	if (typeof response !== "object" || response === null || Array.isArray(response)) {
		throw new Error("Missing user.message receipt for local tools.")
	}
	if (Object.keys(response).length === 0) {
		return undefined
	}
	if ("data" in response && Array.isArray(response.data)) {
		const items: ReadonlyArray<unknown> = response.data
		for (const item of items) {
			if (
				typeof item === "object" &&
				item !== null &&
				"type" in item &&
				item.type === "user.message" &&
				"turn" in item &&
				typeof item.turn === "number" &&
				Number.isSafeInteger(item.turn) &&
				item.turn > 0
			) {
				return { turn: item.turn, id: "id" in item ? textOf(item.id) : undefined }
			}
		}
	}
	throw new Error("Missing or invalid user.message receipt for local tools.")
}

const readEvent = (event: StreamedSessionEvent): LocalToolEvent | undefined => {
	const type = textOf(event.type)
	if (type === undefined) {
		return undefined
	}
	const stop = event.stop_reason
	const stopType =
		typeof stop === "object" && stop !== null && "type" in stop ? textOf(stop.type) : undefined
	const { error } = event
	const errorType =
		typeof error === "object" && error !== null && "type" in error ? textOf(error.type) : undefined
	const errorMessage =
		typeof error === "object" && error !== null && "message" in error
			? textOf(error.message)
			: undefined
	const eventIds =
		typeof stop === "object" &&
		stop !== null &&
		"event_ids" in stop &&
		Array.isArray(stop.event_ids) &&
		stop.event_ids.every((id: unknown) => typeof id === "string")
			? stop.event_ids
			: undefined
	const id = textOf(event.id)
	const name = textOf(event.name)
	const toolUseId = textOf(event.tool_use_id)
	const customToolUseId = textOf(event.custom_tool_use_id)
	const serverName = textOf(event.mcp_server_name)
	const content = readContent(event.content)
	return {
		type,
		...(id === undefined ? {} : { id }),
		...(typeof event.seq === "number" ? { seq: event.seq } : {}),
		...(typeof event.turn === "number" ? { turn: event.turn } : {}),
		...(typeof event.cancelled_event_id === "string"
			? { cancelled_event_id: event.cancelled_event_id }
			: {}),
		...(typeof event.steered_event_id === "string"
			? { steered_event_id: event.steered_event_id }
			: {}),
		...(typeof event.requeued_event_id === "string"
			? { requeued_event_id: event.requeued_event_id }
			: {}),
		...(name === undefined ? {} : { name }),
		...(isJsonValue(event.input) ? { input: event.input } : {}),
		...(toolUseId === undefined ? {} : { tool_use_id: toolUseId }),
		...(customToolUseId === undefined ? {} : { custom_tool_use_id: customToolUseId }),
		...(serverName === undefined ? {} : { mcp_server_name: serverName }),
		...(content === undefined ? {} : { content }),
		...(errorType === undefined
			? {}
			: {
					error: {
						type: errorType,
						...(errorMessage === undefined ? {} : { message: errorMessage }),
					},
				}),
		...(event.truncated === true ? { truncated: true as const } : {}),
		...(event.interrupted === true ? { interrupted: true as const } : {}),
		...(stopType === undefined
			? {}
			: {
					stop_reason: {
						type: stopType,
						...(eventIds === undefined ? {} : { event_ids: eventIds }),
					},
				}),
	}
}

/**
 * Sends a prompt to a session and answers its custom tool calls with in-process tools, following
 * the session's event stream until the turn ends. Pass a `Checkfu` client.
 *
 * A turn can also wait for something no local tool answers, such as an approval or a custom tool that
 * is not in `tools` and may belong to another client. It then returns
 * with `stopReason: "requires_action"`, unless `onRequiresAction` is given: that is told the waiting
 * calls once each, and the turn is followed until someone answers them.
 *
 * A prompt never answers a waiting call. Sent while the session waits, even "yes" ends that wait and
 * the waiting calls never run: approve one with a `user.tool_confirmation` event instead.
 *
 * When an earlier turn ends with a refusal or at a spend limit, the message keeps waiting for the
 * session's next message. It then returns with that turn's `stopReason` and no `text`.
 */
export const runWithLocalTools = async (
	client: LocalToolSessionClient,
	options: {
		readonly sessionId: string
		readonly transport?: "sse" | "websocket"
		readonly prompt: string
		readonly tools: ReadonlyArray<RunnableLocalTool>
		readonly onRequiresAction?: (pendingIds: ReadonlyArray<string>) => Promise<void> | void
		readonly signal?: AbortSignal
	},
): Promise<RunWithLocalToolsResult> => {
	options.signal?.throwIfAborted()
	const { events } = client.sessions
	const toolMap = new Map(options.tools.map((tool) => [tool.name, tool]))
	const seenIds = new Set<string>()
	const answeredCallIds = new Set<string>()
	const reportedIds = new Set<string>()
	const allEvents: Array<LocalToolEvent> = []
	const toolRuns: Array<LocalToolRunRecord> = []
	const pendingCalls: Array<{
		readonly callId: string
		readonly eventId: string | undefined
		readonly tool: RunnableLocalTool
		readonly input: LocalToolJsonValue
	}> = []
	let channel: SessionToolChannel | undefined
	let assistantText = ""
	let truncated = false

	const request = { signal: options.signal }
	const latest = await events.list(options.sessionId, { limit: 1, order: "desc" }, request)
	options.signal?.throwIfAborted()
	const newest = latest.data[0] === undefined ? undefined : readEvent(latest.data[0])
	let lastSeq = newest?.seq

	const receipt = readMessageReceipt(
		await events.send(
			options.sessionId,
			{
				events: [{ type: "user.message", content: [{ type: "text", text: options.prompt }] }],
			},
			request,
		),
	)
	let answeringTurn = receipt?.turn
	let activeTurn: number | undefined
	let requeuedTurn: number | undefined
	let messageLogged = false

	const answerUntilRefresh = async (outstanding: ReadonlyArray<string> | undefined) => {
		if (receipt !== undefined && outstanding === undefined) {
			throw new Error("Missing outstanding tool IDs for the submitted turn.")
		}
		// Each accepted result replaces the pause. An intermediate refresh from another
		// client may still list our last answer, so wait for a pause that excludes it.
		while (!outstanding?.some((id) => answeredCallIds.has(id))) {
			const call = pendingCalls.shift()
			if (call === undefined) {
				return false
			}
			if (
				outstanding !== undefined &&
				!outstanding.includes(call.callId) &&
				(call.eventId === undefined || !outstanding.includes(call.eventId))
			) {
				continue
			}
			if (
				answeredCallIds.has(call.callId) ||
				(call.eventId !== undefined && answeredCallIds.has(call.eventId))
			) {
				continue
			}
			options.signal?.throwIfAborted()
			answeredCallIds.add(call.callId)
			if (call.eventId !== undefined) {
				answeredCallIds.add(call.eventId)
			}
			let output: string
			let isError = false
			try {
				output = stringifyToolResult(
					await call.tool.execute(call.input, {
						sessionId: options.sessionId,
						callId: call.callId,
						signal: options.signal,
					}),
				)
			} catch (error) {
				options.signal?.throwIfAborted()
				isError = true
				output = error instanceof Error ? error.message : String(error)
			}
			options.signal?.throwIfAborted()
			toolRuns.push({ callId: call.callId, toolName: call.tool.name, isError, output })
			const result = {
				type: "user.custom_tool_result",
				custom_tool_use_id: call.callId,
				is_error: isError,
				content: [{ type: "text", text: clipToolResult(output) }],
			} as const
			if (options.transport !== "websocket") {
				await events.send(options.sessionId, { events: [result] }, request)
				continue
			}
			// The tool has run, so a socket that cannot carry its result must not lose it. Both sends
			// carry one ID: if the socket delivered the result before it dropped, the API answers the
			// second send with the first one's receipt.
			const identified = { ...result, id: generateIdempotencyKey() }
			try {
				if (channel !== undefined) {
					await channel.submit(identified)
					continue
				}
			} catch (error) {
				options.signal?.throwIfAborted()
				if (isAPIStatusError(error)) {
					throw error
				}
			}
			await events.send(options.sessionId, { events: [identified] }, request)
		}
		return true
	}

	for (;;) {
		options.signal?.throwIfAborted()
		const stream = events.stream(
			options.sessionId,
			lastSeq === undefined ? {} : { after: lastSeq },
			{
				...(options.signal === undefined ? {} : { signal: options.signal }),
				...(options.transport === "websocket"
					? {
							transport: options.transport,
							onToolChannel: (active: SessionToolChannel) => {
								channel = active
							},
						}
					: {}),
			},
		)
		for await (const raw of stream) {
			options.signal?.throwIfAborted()
			const event = readEvent(raw)
			if (event === undefined) {
				continue
			}
			if (event.seq !== undefined) {
				if (lastSeq !== undefined && event.seq <= lastSeq) {
					continue
				}
				lastSeq = event.seq
			}
			if (receipt !== undefined && answeringTurn !== undefined) {
				if (
					event.type === "user.message_cancelled" &&
					receipt.id !== undefined &&
					event.cancelled_event_id === receipt.id
				) {
					throw new Error("The submitted message was cancelled before its turn started.")
				}
				// The error names the messages the queue dropped; others may still wait. No turn follows.
				if (
					event.error?.type === ERROR_CODES.admissionTimeout &&
					activeTurn !== answeringTurn &&
					receipt.id !== undefined &&
					droppedMessages(event.error.message).includes(receipt.id)
				) {
					throw new Error("The message waited too long for a running slot and was dropped.")
				}
				if (
					event.type === "user.message_steered" &&
					receipt.id !== undefined &&
					event.steered_event_id === receipt.id &&
					event.turn !== undefined
				) {
					answeringTurn = event.turn
					// The turn was already running, so no running status follows.
					activeTurn = event.turn
				}
				if (
					event.type === "user.message_requeued" &&
					receipt.id !== undefined &&
					event.requeued_event_id === receipt.id
				) {
					requeuedTurn = event.turn
				}
				if (event.type === "user.message" && receipt.id !== undefined && event.id === receipt.id) {
					messageLogged = true
				}
				// Text and tool events inherit the turn from the running status on the wire.
				if (event.type === "session.status_running" || event.type === "session.status_idle") {
					activeTurn = event.turn
					if (activeTurn !== undefined && activeTurn > answeringTurn) {
						throw new Error("The session advanced past the submitted turn.")
					}
				}
				const stopReason = event.stop_reason?.type ?? "end_turn"
				// An earlier turn that ended before the message was sent does not hold it back.
				const holdsMessage =
					messageLogged &&
					event.type === "session.status_idle" &&
					stopReason !== "requires_action" &&
					!startsQueuedTurn(stopReason)
				if (
					!holdsMessage &&
					event.type !== "session.status_terminated" &&
					event.type !== "session.archived" &&
					(event.turn ?? activeTurn) !== answeringTurn
				) {
					continue
				}
			}
			const dedupeKey = eventDedupeKey(event)
			if (dedupeKey !== undefined) {
				if (seenIds.has(dedupeKey)) {
					continue
				}
				seenIds.add(dedupeKey)
			}
			allEvents.push(event)
			const settled = (
				stopReason: string,
				pendingIds: ReadonlyArray<string> = [],
			): RunWithLocalToolsResult => ({
				text: assistantText,
				...(truncated ? { truncated: true as const } : {}),
				stopReason,
				...(event.interrupted === true ? { interrupted: true as const } : {}),
				toolRuns,
				pendingIds,
				events: allEvents,
			})
			if (event.type === "agent.message" && event.content !== undefined) {
				const text = event.content
					.flatMap((block) =>
						block.type === "text" && block.text !== undefined ? [block.text] : [],
					)
					.join("")
				if (text.length > 0 || event.truncated) {
					truncated = event.truncated === true
					assistantText = text
				}
			} else if (event.type === "user.custom_tool_result") {
				if (event.custom_tool_use_id !== undefined) {
					answeredCallIds.add(event.custom_tool_use_id)
				}
			} else if (event.type === "agent.custom_tool_use") {
				const callId = customToolCallId(event)
				const tool = event.name === undefined ? undefined : toolMap.get(event.name)
				if (callId !== undefined && tool !== undefined && event.mcp_server_name === undefined) {
					pendingCalls.push({
						callId,
						eventId: event.id,
						tool,
						input: event.input ?? null,
					})
				}
			} else if (event.type === "session.status_idle") {
				const stopReason = event.stop_reason?.type ?? "end_turn"
				if (stopReason !== "requires_action") {
					if (requeuedTurn === undefined || !startsQueuedTurn(stopReason)) {
						return settled(stopReason)
					}
					answeringTurn = requeuedTurn
					requeuedTurn = undefined
					assistantText = ""
					truncated = false
					continue
				}
				const outstanding = event.stop_reason?.event_ids
				if (await answerUntilRefresh(outstanding)) {
					continue
				}
				const pendingIds = outstanding ?? []
				if (options.onRequiresAction === undefined) {
					if (pendingIds.length > 0) {
						return settled(stopReason, pendingIds)
					}
					continue
				}
				const unreported = pendingIds.filter((id) => !reportedIds.has(id))
				if (unreported.length > 0) {
					unreported.forEach((id) => reportedIds.add(id))
					await options.onRequiresAction(unreported)
				}
			} else if (event.type === "session.status_terminated") {
				return settled(event.stop_reason?.type ?? "terminated")
			} else if (event.type === "session.archived") {
				return settled(event.stop_reason?.type ?? "archived")
			}
		}
	}
}
