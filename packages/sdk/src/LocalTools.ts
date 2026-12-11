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
	const toolMap = new Map(options.tools.map((tool) => [tool.name, tool]))
	const maxIterations = options.maxIterations ?? 50
	const pollIntervalMs = options.pollIntervalMs ?? 50
	const seenIds = new Set<string>()
	const answeredCallIds = new Set<string>()
	const allEvents: Array<LocalToolEvent> = []
	const toolRuns: Array<LocalToolRunRecord> = []
	let lastSeq: number | undefined
	let assistantText = ""

	await client.sendEvent(options.sessionId, {
		type: "user.message",
		content: [{ type: "text", text: options.prompt }],
	})

	for (let iteration = 0; iteration < maxIterations; iteration += 1) {
		options.signal?.throwIfAborted()
		const batch = await client.listEvents(options.sessionId, lastSeq)
		const pendingCalls: Array<{
			readonly callId: string
			readonly name: string
			readonly input: LocalToolJsonValue
		}> = []
		let idleStopReason: string | null = null

		for (const event of batch) {
			if (event.seq !== undefined) {
				lastSeq = Math.max(lastSeq ?? 0, event.seq)
			}
			const dedupeKey = event.id ?? `${event.seq ?? ""}:${event.type}`
			if (seenIds.has(dedupeKey)) {
				continue
			}
			seenIds.add(dedupeKey)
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
			} else if (
				event.type === "agent.custom_tool_use" &&
				typeof event.id === "string" &&
				typeof event.name === "string" &&
				!answeredCallIds.has(event.id)
			) {
				pendingCalls.push({
					callId: event.id,
					name: event.name,
					input: event.input ?? null,
				})
			} else if (event.type === "session.status_idle") {
				idleStopReason = event.stop_reason?.type ?? "end_turn"
			}
		}

		if (pendingCalls.length > 0) {
			for (const call of pendingCalls) {
				answeredCallIds.add(call.callId)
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
						isError = true
						output = error instanceof Error ? error.message : String(error)
					}
				}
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

		if (pollIntervalMs > 0) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, pollIntervalMs)
			})
		}
	}

	throw new Error(`runWithLocalTools exceeded maxIterations (${maxIterations}) without settling.`)
}
