import { isJsonValue } from "@earendil-works/chord/json"
import type {
	Api,
	AssistantMessage,
	JsonObject,
	Model,
	ToolCall,
	ToolResultMessage,
	TranscriptContext,
} from "@earendil-works/pi-ai"
import type { ProviderSpec } from "../Providers/Types.ts"
import { extractLastUserText, makeScriptedPiModels } from "./PiModels.ts"

export interface ScriptedToolInvocation {
	readonly name: string
	readonly arguments: JsonObject
}

export interface ScriptedDirectives {
	readonly calls: ReadonlyArray<ScriptedToolInvocation>
	readonly delayMs?: number
	readonly costUsd?: number
	readonly reply?: string
}

type DirectiveName = "call" | "parallel" | "delay" | "cost" | "reply"

const isDirectiveName = (value: string): value is DirectiveName =>
	value === "call" ||
	value === "parallel" ||
	value === "delay" ||
	value === "cost" ||
	value === "reply"

const jsonObjectOf = (value: unknown): JsonObject | undefined =>
	isJsonValue(value) && typeof value === "object" && value !== null && !Array.isArray(value)
		? value
		: undefined

const parseJsonObject = (raw: string): JsonObject => {
	const trimmed = raw.trim()
	if (trimmed.length === 0) {
		return {}
	}
	try {
		const parsed: unknown = JSON.parse(trimmed)
		return jsonObjectOf(parsed) ?? {}
	} catch {
		return {}
	}
}

const parseSingleInvocation = (raw: string): ScriptedToolInvocation | null => {
	const trimmed = raw.trim()
	if (trimmed.length === 0) {
		return null
	}
	const spaceIndex = trimmed.search(/\s/u)
	if (spaceIndex === -1) {
		return { name: trimmed, arguments: {} }
	}
	const name = trimmed.slice(0, spaceIndex).trim()
	if (name.length === 0) {
		return null
	}
	const argsText = trimmed.slice(spaceIndex + 1).trim()
	return { name, arguments: parseJsonObject(argsText) }
}

const splitParallelInvocations = (body: string): ReadonlyArray<string> => {
	const parts: Array<string> = []
	let start = 0
	let braceDepth = 0
	let bracketDepth = 0
	let inString = false
	let escaped = false
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]
		if (inString) {
			if (escaped) {
				escaped = false
			} else if (ch === "\\") {
				escaped = true
			} else if (ch === '"') {
				inString = false
			}
			continue
		}
		if (ch === '"') {
			inString = true
		} else if (ch === "{") {
			braceDepth += 1
		} else if (ch === "}") {
			braceDepth = Math.max(0, braceDepth - 1)
		} else if (ch === "[") {
			bracketDepth += 1
		} else if (ch === "]") {
			bracketDepth = Math.max(0, bracketDepth - 1)
		} else if (ch === ";" && braceDepth === 0 && bracketDepth === 0) {
			parts.push(body.slice(start, i))
			start = i + 1
		}
	}
	parts.push(body.slice(start))
	return parts
}

const findDirectiveEnd = (text: string, bodyStart: number, parseJsonStrings: boolean): number => {
	let bracketDepth = 1
	let inString = false
	let escaped = false
	for (let i = bodyStart; i < text.length; i++) {
		const ch = text[i]
		if (parseJsonStrings && inString) {
			if (escaped) {
				escaped = false
			} else if (ch === "\\") {
				escaped = true
			} else if (ch === '"') {
				inString = false
			}
			continue
		}
		if (parseJsonStrings && ch === '"') {
			inString = true
		} else if (ch === "[") {
			bracketDepth += 1
		} else if (ch === "]") {
			bracketDepth -= 1
			if (bracketDepth === 0) {
				return i
			}
		}
	}
	return -1
}

export const parseScriptedDirectives = (text: string): ScriptedDirectives => {
	const calls: Array<ScriptedToolInvocation> = []
	let delayMs: number | undefined
	let costUsd: number | undefined
	let reply: string | undefined

	let cursor = 0
	while (cursor < text.length) {
		const open = text.indexOf("[", cursor)
		if (open === -1) {
			break
		}
		const colon = text.indexOf(":", open + 1)
		if (colon === -1) {
			break
		}
		const name = text.slice(open + 1, colon)
		if (!isDirectiveName(name)) {
			cursor = open + 1
			continue
		}
		const parseJsonStrings = name === "call" || name === "parallel"
		const close = findDirectiveEnd(text, colon + 1, parseJsonStrings)
		if (close === -1) {
			cursor = open + 1
			continue
		}
		const payload = text.slice(colon + 1, close)
		cursor = close + 1

		if (name === "call") {
			const call = parseSingleInvocation(payload)
			if (call !== null) {
				calls.push(call)
			}
		} else if (name === "parallel") {
			for (const entry of splitParallelInvocations(payload)) {
				const call = parseSingleInvocation(entry)
				if (call !== null) {
					calls.push(call)
				}
			}
		} else if (name === "delay") {
			const parsed = Number(payload.trim())
			if (Number.isFinite(parsed) && parsed >= 0) {
				delayMs = parsed
			}
		} else if (name === "cost") {
			const parsed = Number(payload.trim())
			if (Number.isFinite(parsed) && parsed >= 0) {
				costUsd = parsed
			}
		} else if (name === "reply") {
			reply = payload
		}
	}

	return {
		calls,
		...(delayMs === undefined ? {} : { delayMs }),
		...(costUsd === undefined ? {} : { costUsd }),
		...(reply === undefined ? {} : { reply }),
	}
}

const waitWithAbort = (ms: number, signal: AbortSignal | undefined): Promise<boolean> => {
	if (signal?.aborted === true) {
		return Promise.resolve(false)
	}
	if (ms <= 0) {
		return Promise.resolve(true)
	}
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer)
			resolve(false)
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort)
			resolve(true)
		}, ms)
		signal?.addEventListener("abort", onAbort, { once: true })
	})
}

const toolResultsSinceLastUser = (context: TranscriptContext): ReadonlyArray<ToolResultMessage> => {
	let lastUserIndex = -1
	for (let i = context.messages.length - 1; i >= 0; i--) {
		if (context.messages[i]?.role === "user") {
			lastUserIndex = i
			break
		}
	}
	const results: Array<ToolResultMessage> = []
	for (let i = lastUserIndex + 1; i < context.messages.length; i++) {
		const msg = context.messages[i]
		if (msg?.role === "toolResult") {
			results.push(msg)
		}
	}
	return results
}

const summarizeToolResults = (results: ReadonlyArray<ToolResultMessage>): string =>
	results
		.map((result) => {
			const text = result.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n")
			return `${result.toolName}: ${result.isError ? `[error] ${text}` : text}`
		})
		.join("\n")

const makeUsage = (inputTokens: number, outputTokens: number, costUsd: number | undefined) => ({
	input: inputTokens,
	output: outputTokens,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: inputTokens + outputTokens,
	cost: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: costUsd ?? 0,
		...(costUsd === undefined ? {} : { totalFromProvider: true }),
	},
})

export const scriptedDirectiveHandler = async (
	model: Model<Api>,
	context: TranscriptContext,
	signal?: AbortSignal,
): Promise<AssistantMessage> => {
	const userText = extractLastUserText(context)
	const directives = parseScriptedDirectives(userText)

	if (directives.delayMs !== undefined) {
		const completed = await waitWithAbort(directives.delayMs, signal)
		if (!completed) {
			return {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: makeUsage(0, 0, undefined),
				stopReason: "aborted",
				errorMessage: "Model request was aborted.",
				timestamp: 0,
			}
		}
	} else if (signal?.aborted === true) {
		return {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: makeUsage(0, 0, undefined),
			stopReason: "aborted",
			errorMessage: "Model request was aborted.",
			timestamp: 0,
		}
	}

	const inputTokens = Math.max(1, Math.ceil(userText.length / 4))
	const toolResults = toolResultsSinceLastUser(context)

	if (directives.calls.length > 0 && toolResults.length === 0) {
		const toolCalls: Array<ToolCall> = directives.calls.map((call, index) => ({
			type: "toolCall",
			id: `scripted_call_${index + 1}`,
			name: call.name,
			arguments: call.arguments,
		}))
		return {
			role: "assistant",
			content: toolCalls,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: makeUsage(inputTokens, toolCalls.length * 10, directives.costUsd),
			stopReason: "toolUse",
			timestamp: 0,
		}
	}

	const text =
		toolResults.length > 0
			? (directives.reply ?? summarizeToolResults(toolResults))
			: (directives.reply ?? (userText.trim().length > 0 ? userText.trim() : "ok"))
	const outputTokens = Math.max(1, Math.ceil(text.length / 4))

	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: makeUsage(inputTokens, outputTokens, directives.costUsd),
		stopReason: "stop",
		timestamp: 0,
	}
}

export const makeScriptedDirectiveModels = (customProviders?: ReadonlyArray<ProviderSpec>) =>
	makeScriptedPiModels(scriptedDirectiveHandler, customProviders)
