import type { PublishedTurn } from "@checkfu/domain/Session/PublishedTurn"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { Context } from "@deepseek-ai/cordis"
import AgentRegistry from "@deepseek-ai/dsh-agent"
import type { AgentHandle } from "@deepseek-ai/dsh-agent"
import AgentLoop from "@deepseek-ai/dsh-agent-loop"
import LlmRuntime, {
	MessageId,
	createAssistantMessage,
	createUserMessage,
	freezeMessage,
} from "@deepseek-ai/dsh-llm"
import type { StreamChunk, UserMessage } from "@deepseek-ai/dsh-llm"
import {
	DeepSeekAdapter,
	DeepSeekFileStore,
	PUBLIC_BASE_URL,
	resolveAdapterOptions,
} from "@deepseek-ai/dsh-llm-deepseek"
import SessionStore, { SessionId } from "@deepseek-ai/dsh-session"
import type { SessionEvent } from "@deepseek-ai/dsh-session"
import SessionProjection from "@deepseek-ai/dsh-session-projection"
import SystemPrompt from "@deepseek-ai/dsh-system-prompt"
import ToolRuntime from "@deepseek-ai/dsh-tools"
import * as Schema from "effect/Schema"
import type { HarnessTurnOutcome, HarnessTurnRequest } from "../TurnContract.ts"
import type { RuntimeResponsePreview, StartRuntimePreview } from "../TurnPreviews.ts"
import { SESSION_OUTPUTS_PATH } from "../../Workspace/SessionOutputs.ts"
import type { WorkspaceTool } from "../../Workspace/WorkspaceTools.ts"
import { modelToolText } from "../HarnessTools.ts"
import type { HarnessToolHost } from "../HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn } from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import { latestSegment, omitUnpublishedTurns, operationStart, segmentEvents } from "./History.ts"
import type { DeepSeekOperation, DeepSeekSegment } from "./History.ts"
import { applyToolResult, parkedModelCalls } from "./ParkedTools.ts"
import type { ParkedTools } from "./ParkedTools.ts"
import { durableSessionLog } from "./SessionLog.ts"
import { fetch as workerdFetch } from "./WorkerdTransport.ts"
import { recordRequestsForTurn } from "./RequestUsage.ts"
import type { makeDeepSeekReceipts } from "./RequestUsage.ts"

const key = (operationId: string) => `dsh-operation:${operationId}`
const parkedKey = (operationId: string) => `dsh-parked:${operationId}`
type DeepSeekAnonymousId = ReturnType<
	ConstructorParameters<typeof DeepSeekAdapter>[0]["resolveUserId"]
>
const isDeepSeekAnonymousId = (value: unknown): value is DeepSeekAnonymousId =>
	typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value)

const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)

const assistantParts = (events: ReadonlyArray<SessionEvent>) =>
	events.flatMap((event) => (event.type === "assistant/message" ? [event.data] : []))

const usageOf = (parts: ReturnType<typeof assistantParts>) =>
	parts.reduce(
		(total, { usage }) => ({
			input_tokens: total.input_tokens + (usage?.inputTokens ?? 0),
			output_tokens: total.output_tokens + (usage?.outputTokens ?? 0),
			cache_read_input_tokens: total.cache_read_input_tokens + (usage?.cacheReadTokens ?? 0),
			cache_creation_input_tokens:
				total.cache_creation_input_tokens + (usage?.cacheWriteTokens ?? 0),
		}),
		{
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		},
	)

const resultOf = (events: ReadonlyArray<SessionEvent>): HarnessTurnOutcome => {
	const ended = events.find(({ type }) => type === "turn/end")
	if (ended?.type !== "turn/end") {
		return interruptedTurn
	}
	const reason = ended.data.reason
	if (reason.kind === "aborted" || reason.kind === "interrupted") {
		return interruptedTurn
	}
	const parts = assistantParts(events)
	if (reason.kind === "error") {
		const usage = parts.some((part) => part.usage !== undefined) ? usageOf(parts) : undefined
		return failedHarnessTurn(
			"deepseek_turn_failed",
			"DeepSeek could not complete the turn.",
			false,
			usage,
		)
	}
	const assistant = parts.at(-1)
	const text =
		assistant?.message.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n") ?? ""
	const firstChunk = assistant?.stream[0]
	const startedAt = firstChunk?.type === "chunk" ? firstChunk.time : firstChunk?.time0
	const bounded = truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
	const truncated = reason.kind === "max-tokens" || bounded !== text
	return {
		ok: true,
		reply: {
			...(startedAt === undefined ? {} : { response_started_at: startedAt }),
			thinking: null,
			text: bounded,
			...(truncated ? { truncated: true as const } : {}),
			...usageOf(parts),
			stop_reason: { type: "end_turn" },
		},
	}
}

export const openDeepSeek = async (options: {
	readonly ctx: {
		readonly storage: Parameters<typeof durableSessionLog>[0] & {
			readonly setAlarm: (time: number) => Promise<void>
		}
	}
	readonly first: HarnessTurnRequest
	readonly publishedSeed?: ReadonlyArray<PublishedTurn>
	readonly tools: HarnessToolHost
	readonly startPreview?: StartRuntimePreview
	readonly apiKey: string | null
	readonly baseUrl: string | null
	readonly usage: {
		readonly session: string
		readonly receipts: ReturnType<typeof makeDeepSeekReceipts>
	}
}): Promise<HarnessTurnDriver> => {
	const { storage } = options.ctx
	const provider = options.first.provider
	await options.usage.receipts.recover()
	const readOperation = (operationId: string) => storage.kv.get<DeepSeekOperation>(key(operationId))
	const readParked = (operationId: string) => {
		const parked = storage.kv.get<ParkedTools>(parkedKey(operationId))
		return parked !== undefined && parked.tools.length > 0 ? parked : undefined
	}
	const id = SessionId("checkfu")
	const host = new Context()
	await host.plugin(LlmRuntime)
	await host.plugin(SessionStore)
	await host.plugin(SessionProjection)
	await host.plugin(SystemPrompt)
	await host.plugin(ToolRuntime)
	await host.plugin(AgentRegistry)
	await host.plugin(durableSessionLog(storage))
	const connection = resolveAdapterOptions({
		baseURL: options.baseUrl ?? PUBLIC_BASE_URL,
		defaultContextWindow: 1_000_000,
		maxTokens: 8192,
		models: [{ id: options.first.modelId, inputModalities: ["text"], contextWindow: 1_000_000 }],
	})
	const saved = storage.kv.get<string>("dsh-anonymous")
	const anonymousId = isDeepSeekAnonymousId(saved) ? saved : crypto.randomUUID()
	if (!isDeepSeekAnonymousId(anonymousId)) {
		throw new Error("DeepSeek requires a valid anonymous client identifier.")
	}
	storage.kv.put("dsh-anonymous", anonymousId)
	let current:
		| {
				readonly request: HarnessTurnRequest
				readonly handle: AgentHandle
				readonly start: number
				readonly recordStream: ReturnType<typeof recordRequestsForTurn>
		  }
		| undefined
	const recordStream = (chunks: AsyncIterable<StreamChunk>) => {
		if (current === undefined) {
			throw new Error("No active turn owns the provider stream.")
		}
		return current.recordStream(chunks)
	}
	class MeteredAdapter extends DeepSeekAdapter {
		override async prepareCall(...args: Parameters<DeepSeekAdapter["prepareCall"]>) {
			const call = await super.prepareCall(...args)
			return {
				...call,
				stream: (options: Parameters<typeof call.stream>[0]) => recordStream(call.stream(options)),
			}
		}
		override stream(options: Parameters<DeepSeekAdapter["stream"]>[0]) {
			return recordStream(super.stream(options))
		}
	}
	const adapter = new MeteredAdapter({
		options: () => connection,
		resolveFiles: () => new DeepSeekFileStore({ fetch: workerdFetch }),
		resolveAuth: async () => ({
			headers:
				provider === "openrouter"
					? { authorization: `Bearer ${options.apiKey ?? ""}` }
					: { "x-api-key": options.apiKey ?? "" },
		}),
		// The adapter only uses this stable random ID as an opaque request header.
		resolveUserId: () => anonymousId,
		prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
	})
	host.llm.registerAdapter([provider], adapter)
	await host.plugin(AgentLoop, { agents: [] })

	const agentOptions = { provider, model: options.first.modelId, maxTokens: 8192 }
	const setup = (context: Context) => {
		let attempt: string | undefined
		let preview: RuntimeResponsePreview | undefined
		const seenText = new Set<number>()
		context.on("agent/assistant-stream", ({ agent, frame }) => {
			const live = current
			if (live?.handle.agent !== agent) {
				return
			}
			if (frame.type === "start") {
				attempt = frame.attemptId
				preview = undefined
				seenText.clear()
			}
			if (frame.type !== "chunk" || frame.attemptId !== attempt) {
				return
			}
			preview ??= options.startPreview?.(live.request.operationId, frame.time)
			const { chunk } = frame
			if (chunk.type === "block-start" && chunk.blockType === "reasoning") {
				preview?.thinking()
			}
			if (chunk.type === "text-delta") {
				if (!seenText.has(chunk.index) && seenText.size > 0) {
					preview?.text(chunk.index, "\n")
				}
				seenText.add(chunk.index)
				preview?.text(chunk.index, chunk.text)
			}
		})
		context.systemPrompt.section({
			name: "checkfu",
			order: 0,
			interpolate: false,
			complete: true,
			text: () =>
				[
					options.first.system ?? "",
					current?.request.systemContext ?? "",
					`Use Checkfu workspace tools to work with files and commands. Save files to share under ${SESSION_OUTPUTS_PATH}.`,
				]
					.filter(Boolean)
					.join("\n\n"),
		})
	}
	let registrations: Array<() => void> = []
	const registerTools = (context: Context, tools: ReadonlyArray<WorkspaceTool>) => {
		for (const release of registrations) {
			release()
		}
		registrations = []
		for (const tool of tools) {
			registrations.push(
				context.tools.register({
					name: tool.name,
					description: tool.description,
					parameters: decodeJsonObject(tool.parameters),
					output: {
						schema: { type: "string" },
						render: (_, value) => [{ type: "text", text: String(value) }],
					},
					execute: async (input, execution) => {
						const active = current
						if (active === undefined) {
							throw new Error("No DeepSeek turn owns this tool call.")
						}
						const { request, start } = active
						const call = {
							id: execution.callId,
							name: tool.name,
							arguments: decodeJsonObject(input),
						}
						// Persist the native assistant and tool call before the host can act on it.
						await log.flush()
						const outcome = await options.tools.call(request, call, execution.signal)
						if (outcome.kind === "paused") {
							const parked = readParked(request.operationId)
							storage.kv.put(parkedKey(request.operationId), {
								start,
								tools: [...(parked?.tools ?? []), { call, action: outcome.action }],
							} satisfies ParkedTools)
							execution.concludeTurn()
							return "Waiting for the Checkfu tool result."
						}
						const text = modelToolText(outcome.result, outcome.truncated)
						if (outcome.result.isError) {
							throw new Error(text || "Workspace tool failed.")
						}
						return text
					},
				}),
			)
		}
	}

	const log = host.sessionPersistence
	let owner: Promise<AgentHandle> | undefined
	const openAgent = async () =>
		(await log.stat(id)) === undefined
			? host.agents.create({ sessionId: id, agentOptions, setup })
			: host.agents.resume({ resumeSessionId: id, agentOptions, setup })
	const getAgent = () => {
		owner ??= openAgent().catch((error: unknown) => {
			owner = undefined
			throw error
		})
		return owner
	}
	let finishing: Promise<void> | undefined
	const finish = (handle: AgentHandle) => {
		finishing ??= (async () => {
			try {
				await handle.agent.whenIdle()
				await log.flush()
			} catch (error) {
				try {
					await handle.dispose()
				} catch (disposalError) {
					throw new AggregateError(
						[error, disposalError],
						"DeepSeek could not release its agent.",
						{
							cause: disposalError,
						},
					)
				} finally {
					owner = undefined
					registrations = []
				}
				throw error
			} finally {
				current = undefined
				finishing = undefined
			}
		})()
		return finishing
	}
	const readLog = async (offset: number, signal: AbortSignal) => {
		await using reader = await log.open(id, "read", { signal })
		return (await reader.read(offset, -1, { signal })).events
	}
	const seedPublishedHistory = async (handle: AgentHandle, signal: AbortSignal) => {
		const prefix = options.publishedSeed
		const receipt = "dsh-published-history-seeded"
		if (prefix === undefined || storage.kv.get(receipt) === true) {
			return
		}
		const existing = new Set(
			(await readLog(0, signal)).flatMap((event) => {
				if (event.type === "user/message") {
					return [event.data.id]
				}
				if (event.type === "assistant/message") {
					return [event.data.message.id]
				}
				return []
			}),
		)
		const { session } = handle.agent
		for (const { turn, user, assistant } of prefix) {
			const userId = MessageId(`checkfu-history-${turn}-user`)
			if (!existing.has(userId)) {
				const message = createUserMessage({
					content: [{ type: "text", text: user }],
					source: { kind: "user" },
				})
				session.append("user/message", freezeMessage({ ...message, id: userId }), {
					surfaceOp: "append",
				})
			}
			const assistantId = MessageId(`checkfu-history-${turn}-assistant`)
			if (!existing.has(assistantId)) {
				const message = createAssistantMessage({
					content: [{ type: "text", text: assistant }],
					source: { provider, model: options.first.modelId },
				})
				session.append(
					"assistant/message",
					{ turn: 0, step: 0, message: freezeMessage({ ...message, id: assistantId }), stream: [] },
					{ surfaceOp: "append" },
				)
			}
		}
		await log.flush()
		storage.kv.put(receipt, true)
	}
	const wake = async (
		handle: AgentHandle,
		request: HarnessTurnRequest,
		segment: DeepSeekSegment,
		message: UserMessage,
	) => {
		current = {
			request,
			handle,
			start: segment.start,
			recordStream: recordRequestsForTurn({
				...options.usage,
				turn: request.turn,
				provider,
				model: request.modelId,
				active: () => current?.request === request,
			}),
		}
		try {
			handle.agent.followup(message)
		} catch (error) {
			await finish(handle)
			throw error
		}
	}
	const resume = async (
		request: HarnessTurnRequest,
		operation: Exclude<DeepSeekOperation, number>,
		parked: ParkedTools,
		handle: AgentHandle,
		signal: AbortSignal,
	) => {
		const events = await readLog(parked.start, signal)
		const modelCalls = parkedModelCalls(events, parked)
		const outcomes = await Promise.all(
			parked.tools.map(({ call }) => options.tools.call(request, call, signal)),
		)
		signal.throwIfAborted()
		if (outcomes.some((outcome) => outcome.kind === "paused")) {
			storage.kv.put(parkedKey(request.operationId), {
				...parked,
				tools: parked.tools.map(({ call }, index) => {
					const outcome = outcomes[index]
					return { call, action: outcome?.kind === "paused" ? outcome.action : null }
				}),
			} satisfies ParkedTools)
			return
		}
		const previous = operation.continuations ?? []
		const prepared = previous.at(-1)
		const message =
			prepared?.preparing === true
				? freezeMessage({
						id: prepared.messageId,
						role: "user",
						content: [],
						source: { kind: "user" },
					})
				: createUserMessage({ content: [], source: { kind: "user" } })
		const segment = {
			start: prepared?.preparing === true ? prepared.start : handle.agent.session.seq,
			messageId: message.id,
		}
		const prefix = prepared?.preparing === true ? previous.slice(0, -1) : previous
		// Keep the same cursor and wake identity if a restart interrupts preparation.
		storage.kv.put(key(request.operationId), {
			...operation,
			continuations: [...prefix, { ...segment, preparing: true }],
		} satisfies DeepSeekOperation)
		for (const [index, modelCall] of modelCalls.entries()) {
			const outcome = outcomes[index]
			if (outcome?.kind !== "result") {
				throw new Error("DeepSeek did not receive a result for a parked tool.")
			}
			applyToolResult(handle.agent.session, events, modelCall, outcome.result, outcome.truncated)
		}
		await finish(handle)
		signal.throwIfAborted()
		// The next native request can start only after all tool results are durable.
		storage.transactionSync(() => {
			storage.kv.put(key(request.operationId), {
				...operation,
				continuations: [...prefix, segment],
			} satisfies DeepSeekOperation)
			storage.kv.put(parkedKey(request.operationId), { ...parked, tools: [] } satisfies ParkedTools)
		})
		// An empty user message wakes the native loop and has no blocks on the wire.
		await wake(handle, request, segment, message)
	}
	return {
		submit: async (request, signal) => {
			signal.throwIfAborted()
			const operation = readOperation(request.operationId)
			const parked = readParked(request.operationId)
			if (options.apiKey === null || (operation !== undefined && parked === undefined)) {
				return
			}
			// Schedule recovery before publishing the start cursor or entering model code.
			await storage.setAlarm(Date.now() + 5000)
			signal.throwIfAborted()
			const opening = getAgent()
			const handle = await opening
			const tools = await options.tools.list(request, signal)
			signal.throwIfAborted()
			if (current !== undefined || owner !== opening) {
				throw new Error("The DeepSeek agent is not available for submission.")
			}
			registerTools(handle.agent.ctx, tools)
			if (operation !== undefined) {
				if (typeof operation !== "number" && parked !== undefined) {
					await resume(request, operation, parked, handle, signal)
				}
				return
			}
			const unpublished = request.unpublishedOperationIds.flatMap((operationId) => {
				const old = readOperation(operationId)
				return old === undefined ? [] : [old]
			})
			const offset = unpublished.reduce<number>((earliest, old) => {
				return Math.min(earliest, operationStart(old))
			}, handle.agent.session.seq)
			const history = unpublished.length === 0 ? [] : await readLog(offset, signal)
			signal.throwIfAborted()
			if (readOperation(request.operationId) !== undefined) {
				return
			}
			if (current !== undefined || owner !== opening) {
				throw new Error("The DeepSeek agent is not available for submission.")
			}
			omitUnpublishedTurns(handle.agent.session, history, offset, unpublished)
			await seedPublishedHistory(handle, signal)
			signal.throwIfAborted()
			const message = createUserMessage({
				content: [{ type: "text", text: request.text }],
				source: { kind: "user" },
			})
			const segment = { start: handle.agent.session.seq, messageId: message.id }
			storage.kv.put(key(request.operationId), segment satisfies DeepSeekOperation)
			await wake(handle, request, segment, message)
		},
		settle: async (request, signal) => {
			if (options.apiKey === null) {
				return failedHarnessTurn(
					"missing_credentials",
					`Set ${provider === "openrouter" ? "OPENROUTER_API_KEY" : "DEEPSEEK_API_KEY"} to run this DeepSeek model.`,
					true,
				)
			}
			const operation = readOperation(request.operationId)
			if (operation === undefined) {
				return null
			}
			if (current?.request.operationId === request.operationId) {
				await finish(current.handle)
			} else {
				// Opening a fresh owner repairs an incomplete turn in the saved log.
				await getAgent()
			}
			const segment = latestSegment(operation)
			const offset = operationStart(segment)
			const nativeEvents = segmentEvents(await readLog(offset, signal), offset, segment)
			const parked = readParked(request.operationId)
			const calls = parked?.tools.flatMap(({ action }) => (action === null ? [] : [action])) ?? []
			return calls.length > 0
				? { ok: "paused", calls, model_usage: usageOf(assistantParts(nativeEvents)) }
				: resultOf(nativeEvents)
		},
		abort: async (operationId) => {
			if (current?.request.operationId === operationId) {
				const { handle } = current
				handle.agent.cancel({ kind: "user" })
				await finish(handle)
			}
			return true
		},
		alarm: async () => {},
	}
}
