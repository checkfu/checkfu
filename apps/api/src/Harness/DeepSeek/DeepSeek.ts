import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { Context } from "@deepseek-ai/cordis"
import AgentRegistry from "@deepseek-ai/dsh-agent"
import type { AgentHandle } from "@deepseek-ai/dsh-agent"
import AgentLoop from "@deepseek-ai/dsh-agent-loop"
import LlmRuntime, { createUserMessage } from "@deepseek-ai/dsh-llm"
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
import type { PiTurnOutcome, PiTurnRequest } from "../../Pi/PiTurn.ts"
import { SESSION_OUTPUTS_PATH } from "../../Workspace/SessionOutputs.ts"
import type {
	WorkspaceTool,
	WorkspaceToolCall,
	WorkspaceToolResult,
} from "../../Workspace/WorkspaceTools.ts"
import { failedHarnessTurn, interruptedTurn } from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import { omitUnpublishedTurns, operationEvents, operationStart } from "./History.ts"
import type { DeepSeekOperation } from "./History.ts"
import { durableSessionLog } from "./SessionLog.ts"
import { fetch as workerdFetch } from "./WorkerdTransport.ts"

const PROVIDER = "deepseek"
const key = (operationId: string) => `dsh-operation:${operationId}`
type DeepSeekAnonymousId = ReturnType<
	ConstructorParameters<typeof DeepSeekAdapter>[0]["resolveUserId"]
>
const isDeepSeekAnonymousId = (value: unknown): value is DeepSeekAnonymousId =>
	typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value)

const decodeJsonObject = Schema.decodeUnknownSync(Schema.JsonObject)

const resultOf = (events: ReadonlyArray<SessionEvent>): PiTurnOutcome => {
	const ended = events.find(({ type }) => type === "turn/end")
	if (ended?.type !== "turn/end") {
		return interruptedTurn
	}
	const reason = ended.data.reason
	if (reason.kind === "aborted" || reason.kind === "interrupted") {
		return interruptedTurn
	}
	if (reason.kind === "error") {
		return failedHarnessTurn("deepseek_turn_failed", "DeepSeek could not complete the turn.")
	}
	const parts = events.flatMap((event) =>
		event.type === "assistant/message" && event.data.turn === ended.data.turn ? [event.data] : [],
	)
	const text =
		parts
			.at(-1)
			?.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n") ?? ""
	const bounded = truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
	const usage = parts.reduce(
		(total, { usage }) => ({
			input: total.input + (usage?.inputTokens ?? 0),
			output: total.output + (usage?.outputTokens ?? 0),
			read: total.read + (usage?.cacheReadTokens ?? 0),
			write: total.write + (usage?.cacheWriteTokens ?? 0),
		}),
		{ input: 0, output: 0, read: 0, write: 0 },
	)
	return {
		ok: true,
		reply: {
			thinking: null,
			text: bounded,
			...(bounded === text ? {} : { truncated: true as const }),
			input_tokens: usage.input,
			output_tokens: usage.output,
			cache_read_input_tokens: usage.read,
			cache_creation_input_tokens: usage.write,
			stop_reason: { type: reason.kind === "max-tokens" ? "budget_reached" : "end_turn" },
		},
	}
}

export const openDeepSeek = async (options: {
	readonly ctx: {
		readonly storage: Parameters<typeof durableSessionLog>[0] & {
			readonly setAlarm: (time: number) => Promise<void>
		}
	}
	readonly first: PiTurnRequest
	readonly workspaceTools: ReadonlyArray<WorkspaceTool>
	readonly apiKey: string | null
	readonly baseUrl: string | null
	readonly execute: (
		request: PiTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
	) => Promise<WorkspaceToolResult>
}): Promise<HarnessTurnDriver> => {
	const { storage } = options.ctx
	const readOperation = (operationId: string) => storage.kv.get<DeepSeekOperation>(key(operationId))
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
	const adapter = new DeepSeekAdapter({
		options: () => connection,
		resolveFiles: () => new DeepSeekFileStore({ fetch: workerdFetch }),
		resolveAuth: async () => ({ headers: { "x-api-key": options.apiKey ?? "" } }),
		// The adapter only uses this stable random ID as an opaque request header.
		resolveUserId: () => anonymousId,
		prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
	})
	host.llm.registerAdapter([PROVIDER], adapter)
	await host.plugin(AgentLoop, { agents: [] })

	let current: { readonly request: PiTurnRequest; readonly handle: AgentHandle } | undefined
	const agentOptions = { provider: PROVIDER, model: options.first.modelId, maxTokens: 8192 }
	const setup = (context: Context) => {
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
		for (const tool of options.workspaceTools) {
			context.tools.register({
				name: tool.name,
				description: tool.description,
				parameters: decodeJsonObject(tool.parameters),
				output: {
					schema: { type: "string" },
					render: (_, value) => [{ type: "text", text: String(value) }],
				},
				execute: async (input, execution) => {
					const request = current?.request
					if (request === undefined) {
						throw new Error("No DeepSeek turn owns this tool call.")
					}
					const result = await options.execute(
						request,
						{
							id: execution.callId,
							name: tool.name,
							arguments: decodeJsonObject(input),
						},
						execution.signal,
					)
					const text = result.content
						.flatMap((part) => (part.type === "text" ? [part.text] : []))
						.join("\n")
					if (result.isError) {
						throw new Error(text || "Workspace tool failed.")
					}
					return text
				},
			})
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
				}
				throw error
			} finally {
				current = undefined
				finishing = undefined
			}
		})()
		return finishing
	}
	return {
		submit: async (request, signal) => {
			signal.throwIfAborted()
			if (options.apiKey === null || readOperation(request.operationId) !== undefined) {
				return
			}
			// Schedule recovery before publishing the start cursor or entering model code.
			await storage.setAlarm(Date.now() + 5000)
			signal.throwIfAborted()
			const opening = getAgent()
			const handle = await opening
			const unpublished = request.unpublishedOperationIds.flatMap((operationId) => {
				const operation = readOperation(operationId)
				return operation === undefined ? [] : [operation]
			})
			const offset = unpublished.reduce<number>((earliest, operation) => {
				return Math.min(earliest, operationStart(operation))
			}, handle.agent.session.seq)
			let history: ReadonlyArray<SessionEvent> = []
			if (unpublished.length > 0) {
				await using reader = await log.open(id, "read", { signal })
				history = (await reader.read(offset, -1, { signal })).events
			}
			signal.throwIfAborted()
			if (readOperation(request.operationId) !== undefined) {
				return
			}
			if (current !== undefined) {
				throw new Error("A DeepSeek turn is already running.")
			}
			if (owner !== opening) {
				throw new Error("The DeepSeek agent changed before submission.")
			}
			if (history.length > 0) {
				omitUnpublishedTurns(handle.agent.session, history, offset, unpublished)
			}
			const message = createUserMessage({
				content: [{ type: "text", text: request.text }],
				source: { kind: "user" },
			})
			storage.kv.put(key(request.operationId), {
				start: handle.agent.session.seq,
				messageId: message.id,
			} satisfies DeepSeekOperation)
			current = { request, handle }
			try {
				handle.agent.followup(message)
			} catch (error) {
				await finish(handle)
				throw error
			}
		},
		settle: async (request) => {
			if (options.apiKey === null) {
				return failedHarnessTurn(
					"missing_credentials",
					"Set DEEPSEEK_API_KEY to run DeepSeek.",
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
			await using reader = await log.open(id, "read")
			const offset = operationStart(operation)
			const { events } = await reader.read(offset)
			return resultOf(operationEvents(events, offset, operation))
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
