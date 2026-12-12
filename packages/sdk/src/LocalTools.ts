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
	readonly inputSchema: LocalToolJsonObject
	readonly execute: (
		input: LocalToolJsonValue,
		ctx: LocalToolContext,
	) => Promise<LocalToolJsonValue> | LocalToolJsonValue
}

export const defineTool = <
	TInput = LocalToolJsonValue,
	TResult extends LocalToolJsonValue = LocalToolJsonValue,
>(
	definition: RawLocalToolDefinition<TResult> | ParsedLocalToolDefinition<TInput, TResult>,
): ErasedLocalToolDefinition => {
	if (definition.name.trim().length === 0) {
		throw new Error("defineTool requires a non-empty tool name.")
	}
	if (definition.parse !== undefined) {
		const { parse, execute } = definition
		return {
			name: definition.name,
			description: definition.description,
			inputSchema: definition.inputSchema,
			execute: (input, ctx) => execute(parse(input), ctx),
		}
	}
	const { execute } = definition
	return {
		name: definition.name,
		description: definition.description,
		inputSchema: definition.inputSchema,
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
	readonly type: string
	readonly name?: string
	readonly input?: LocalToolJsonValue
	readonly tool_use_id?: string
	readonly custom_tool_use_id?: string
	readonly content?: ReadonlyArray<LocalToolContentBlock>
	readonly stop_reason?: { readonly type: string }
}

export type LocalToolOutgoingEvent =
	| {
			readonly type: "user.message"
			readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
	  }
	| {
			readonly type: "user.custom_tool_result"
			readonly custom_tool_use_id: string
			readonly is_error: boolean
			readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
	  }

export interface LocalToolSessionClient {
	readonly sendEvent: (sessionId: string, event: LocalToolOutgoingEvent) => Promise<void>
	readonly listEvents: (
		sessionId: string,
		afterSeq?: number,
	) => Promise<ReadonlyArray<LocalToolEvent>>
}

export interface LocalToolRunRecord {
	readonly callId: string
	readonly toolName: string
	readonly isError: boolean
	readonly output: string
}

export interface RunWithLocalToolsResult {
	readonly text: string
	readonly stopReason: string
	readonly toolRuns: ReadonlyArray<LocalToolRunRecord>
	readonly events: ReadonlyArray<LocalToolEvent>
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

const sleepWithSignal = (ms: number, signal?: AbortSignal): Promise<void> => {
	if (signal === undefined) {
		return new Promise<void>((resolve) => {
			setTimeout(resolve, ms)
		})
	}
	return new Promise<void>((resolve, reject) => {
		const rejectAborted = () => {
			try {
				signal.throwIfAborted()
			} catch (error) {
				reject(error)
				return
			}
			const error = new Error("The operation was aborted.")
			error.name = "AbortError"
			reject(error)
		}
		if (signal.aborted) {
			rejectAborted()
			return
		}
		const onAbort = () => {
			clearTimeout(timer)
			rejectAborted()
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort)
			resolve()
		}, ms)
		signal.addEventListener("abort", onAbort, { once: true })
	})
}

/**
 * Executes a Checkfu session turn with local in-process tools over the existing `requires_action`
 * pause/resume event protocol (zero extra WebSocket required).
 */
export const runWithLocalTools = async (
	client: LocalToolSessionClient,
	options: {
		readonly sessionId: string
		readonly prompt: string
		readonly tools: ReadonlyArray<ErasedLocalToolDefinition>
		readonly maxIterations?: number
		readonly pollIntervalMs?: number
		readonly signal?: AbortSignal
	},
): Promise<RunWithLocalToolsResult> => {
	options.signal?.throwIfAborted()

	const toolMap = new Map(options.tools.map((tool) => [tool.name, tool]))
	const maxIterations = options.maxIterations ?? 50
	const pollIntervalMs = options.pollIntervalMs ?? 50
	const seenIds = new Set<string>()
	const answeredCallIds = new Set<string>()
	const allEvents: Array<LocalToolEvent> = []
	const toolRuns: Array<LocalToolRunRecord> = []
	let lastSeq: number | undefined
	let assistantText = ""

	// Anchor cursor past any pre-existing history so prior turns cannot re-execute local tools
	// or short-circuit this turn with stale assistant text / idle events.
	for (;;) {
		options.signal?.throwIfAborted()
		const previousLastSeq = lastSeq
		const existing = await client.listEvents(options.sessionId, lastSeq)
		options.signal?.throwIfAborted()
		if (existing.length === 0) {
			break
		}
		let sawNewEvent = false
		for (const event of existing) {
			if (event.seq !== undefined) {
				lastSeq = lastSeq === undefined ? event.seq : Math.max(lastSeq, event.seq)
			}
			const dedupeKey = eventDedupeKey(event)
			if (dedupeKey !== undefined && !seenIds.has(dedupeKey)) {
				seenIds.add(dedupeKey)
				sawNewEvent = true
			}
			if (
				event.type === "user.custom_tool_result" &&
				typeof event.custom_tool_use_id === "string"
			) {
				answeredCallIds.add(event.custom_tool_use_id)
			} else if (event.type === "agent.custom_tool_use") {
				const callId = customToolCallId(event)
				if (callId !== undefined) {
					answeredCallIds.add(callId)
				}
				if (typeof event.id === "string") {
					answeredCallIds.add(event.id)
				}
			}
		}
		if (!sawNewEvent && lastSeq === previousLastSeq) {
			break
		}
	}

	const baselineSeq = lastSeq

	options.signal?.throwIfAborted()
	await client.sendEvent(options.sessionId, {
		type: "user.message",
		content: [{ type: "text", text: options.prompt }],
	})

	for (let iteration = 0; iteration < maxIterations; iteration += 1) {
		options.signal?.throwIfAborted()
		const batch = await client.listEvents(options.sessionId, lastSeq)
		options.signal?.throwIfAborted()
		const pendingCalls: Array<{
			readonly callId: string
			readonly eventId: string | undefined
			readonly name: string
			readonly input: LocalToolJsonValue
		}> = []
		let idleStopReason: string | null = null
		let terminalStopReason: string | null = null

		for (const event of batch) {
			if (event.seq !== undefined) {
				lastSeq = lastSeq === undefined ? event.seq : Math.max(lastSeq, event.seq)
				if (baselineSeq !== undefined && event.seq <= baselineSeq) {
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

			if (event.type === "agent.message" && event.content !== undefined) {
				const text = event.content
					.filter(
						(block): block is { readonly type: "text"; readonly text: string } =>
							block.type === "text" && typeof block.text === "string",
					)
					.map((block) => block.text)
					.join("")
				if (text.length > 0) {
					assistantText = text
				}
			} else if (event.type === "user.custom_tool_result") {
				if (typeof event.custom_tool_use_id === "string") {
					answeredCallIds.add(event.custom_tool_use_id)
				}
			} else if (event.type === "agent.custom_tool_use") {
				const callId = customToolCallId(event)
				if (
					callId !== undefined &&
					typeof event.name === "string" &&
					!answeredCallIds.has(callId) &&
					(event.id === undefined || !answeredCallIds.has(event.id))
				) {
					pendingCalls.push({
						callId,
						eventId: event.id,
						name: event.name,
						input: event.input ?? null,
					})
				}
			} else if (event.type === "session.status_running") {
				idleStopReason = null
			} else if (event.type === "session.status_idle") {
				const stopReason = event.stop_reason?.type ?? "end_turn"
				idleStopReason = stopReason
				if (stopReason !== "requires_action") {
					pendingCalls.length = 0
				}
			} else if (event.type === "session.status_terminated") {
				pendingCalls.length = 0
				terminalStopReason = event.stop_reason?.type ?? "terminated"
			} else if (event.type === "session.archived") {
				pendingCalls.length = 0
				terminalStopReason = terminalStopReason ?? event.stop_reason?.type ?? "archived"
			}
		}

		if (terminalStopReason !== null) {
			return {
				text: assistantText,
				stopReason: terminalStopReason,
				toolRuns,
				events: allEvents,
			}
		}

		const unansweredCalls = pendingCalls.filter(
			(call) =>
				!answeredCallIds.has(call.callId) &&
				(call.eventId === undefined || !answeredCallIds.has(call.eventId)),
		)

		if (unansweredCalls.length > 0) {
			for (const call of unansweredCalls) {
				options.signal?.throwIfAborted()
				answeredCallIds.add(call.callId)
				if (call.eventId !== undefined) {
					answeredCallIds.add(call.eventId)
				}
				const tool = toolMap.get(call.name)
				let output: string
				let isError = false
				if (tool === undefined) {
					isError = true
					output = `Unknown local tool "${call.name}".`
				} else {
					try {
						const result = await tool.execute(call.input, {
							sessionId: options.sessionId,
							callId: call.callId,
							signal: options.signal,
						})
						output = stringifyToolResult(result)
					} catch (error) {
						if (options.signal?.aborted) {
							options.signal.throwIfAborted()
						}
						isError = true
						output = error instanceof Error ? error.message : String(error)
					}
				}
				options.signal?.throwIfAborted()
				toolRuns.push({
					callId: call.callId,
					toolName: call.name,
					isError,
					output,
				})
				await client.sendEvent(options.sessionId, {
					type: "user.custom_tool_result",
					custom_tool_use_id: call.callId,
					is_error: isError,
					content: [{ type: "text", text: output }],
				})
			}
			continue
		}

		if (idleStopReason !== null && idleStopReason !== "requires_action") {
			return {
				text: assistantText,
				stopReason: idleStopReason,
				toolRuns,
				events: allEvents,
			}
		}

		if (pollIntervalMs > 0 && iteration + 1 < maxIterations) {
			await sleepWithSignal(pollIntervalMs, options.signal)
		}
	}

	throw new Error(`runWithLocalTools exceeded maxIterations (${maxIterations}) without settling.`)
}
