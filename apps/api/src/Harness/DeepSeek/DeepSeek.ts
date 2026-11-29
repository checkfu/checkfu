import type { DurableObjectState } from "@alchemy.run/cloudflare"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { Context } from "@deepseek-ai/cordis"
import AgentRegistry from "@deepseek-ai/dsh-agent"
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
	readonly ctx: DurableObjectState["Service"]["raw"]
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

	let current: PiTurnRequest | undefined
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
					current?.systemContext ?? "",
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
					const request = current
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
	const handle =
		(await log.stat(id)) === undefined
			? await host.agents.create({ sessionId: id, agentOptions, setup })
			: await host.agents.resume({ resumeSessionId: id, agentOptions, setup })
	const { agent } = handle
	return {
		submit: async (request) => {
			if (
				options.apiKey === null ||
				storage.kv.get<number>(key(request.operationId)) !== undefined
			) {
				return
			}
			if (current !== undefined) {
				throw new Error("A DeepSeek turn is already running.")
			}
			// Schedule recovery before publishing the start cursor or entering model code.
			await storage.setAlarm(Date.now() + 5000)
			if (storage.kv.get<number>(key(request.operationId)) !== undefined) {
				return
			}
			current = request
			storage.kv.put(key(request.operationId), agent.session.seq)
			agent.followup(
				createUserMessage({
					content: [{ type: "text", text: request.text }],
					source: { kind: "user" },
				}),
			)
		},
		settle: async (request) => {
			if (options.apiKey === null) {
				return failedHarnessTurn(
					"missing_credentials",
					"Set DEEPSEEK_API_KEY to run DeepSeek.",
					true,
				)
			}
			const start = storage.kv.get<number>(key(request.operationId))
			if (start === undefined) {
				return null
			}
			if (current?.operationId === request.operationId) {
				await agent.whenIdle()
				await log.flush()
				current = undefined
			}
			await using reader = await log.open(id, "read")
			return resultOf((await reader.read(start)).events)
		},
		abort: async (operationId) => {
			if (current?.operationId === operationId) {
				agent.cancel({ kind: "user" })
				await agent.whenIdle()
			}
			return true
		},
		alarm: async () => {},
	}
}
