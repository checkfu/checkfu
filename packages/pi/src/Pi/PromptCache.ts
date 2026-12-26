import type { Api, CacheRetention, Message, Model } from "@earendil-works/pi-ai"
import { GenerationTask, defineExtension, hook } from "@earendil-works/pi-durable"
import type { Extension, JsonObject } from "@earendil-works/pi-durable"
import { SessionSystemContext } from "./PiDocRegistry.ts"

/**
 * Request long prompt-cache retention (`1h` on Anthropic, `24h` on OpenAI) where
 * the provider supports it; `pi-ai` falls back automatically for providers that do not.
 */
export const PROMPT_CACHE_RETENTION: CacheRetention = "long"

/**
 * Counts the contiguous leading `system` messages produced by Pi Durable for the
 * agent version's static head (instructions, static extension sections, and tool declarations).
 */
const leadingSystemMessageCount = (messages: ReadonlyArray<Message>): number => {
	let count = 0
	while (count < messages.length && messages[count]?.role === "system") {
		count += 1
	}
	return count
}

/** Pi writes a system message after every summary, reset and imported history, also for an agent it has nothing to say for. */
const saysNothing = (message: Message): boolean =>
	message.role === "system" &&
	message.content.length === 0 &&
	Object.keys(message.sections ?? {}).length === 0 &&
	(message.toolsAdded ?? []).length === 0 &&
	(message.toolsRemoved ?? []).length === 0

/** Named system section key holding per-session dynamic context after the static prompt head. */
export const DYNAMIC_SESSION_CONTEXT_SECTION = "session_context"

/**
 * Splits dynamic session context after the static leading system head while keeping
 * its position fixed across turns so multi-turn conversation prefixes stay append-only.
 * Stored as a named section so `pi-ai`'s system-message collapsing always appends it
 * strictly after static `content`, `<codemode>`, and `<instructions>` blocks. With no static head it leads the request
 * itself: providers treat only the first system message as the prompt.
 */
export const injectDynamicSystemContext = (
	messages: ReadonlyArray<Message>,
	dynamicText: string,
	timestamp = 0,
): ReadonlyArray<Message> => {
	if (dynamicText.length === 0) {
		return messages
	}
	const insertAt = leadingSystemMessageCount(messages)
	const head = messages.slice(0, insertAt).filter((message) => !saysNothing(message))
	const dynamicMessage: Message =
		head.length === 0
			? {
					role: "system",
					content: dynamicText,
					timestamp,
				}
			: {
					role: "system",
					content: "",
					sections: { [DYNAMIC_SESSION_CONTEXT_SECTION]: dynamicText },
					timestamp,
				}
	return [...head, dynamicMessage, ...messages.slice(insertAt)]
}

interface AnthropicSystemTextBlock {
	readonly type: "text"
	readonly text: string
	readonly cache_control?: { readonly type: "ephemeral"; readonly ttl?: "1h" | "5m" }
}

interface OpenAISystemMessageItem extends JsonObject {
	readonly role: "system" | "developer"
	readonly content: string
}

const isJsonObject = (value: unknown): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const isAnthropicSystemTextBlock = (value: unknown): value is AnthropicSystemTextBlock =>
	isJsonObject(value) && value.type === "text" && typeof value.text === "string"

const isOpenAISystemMessageItem = (value: unknown): value is OpenAISystemMessageItem =>
	isJsonObject(value) &&
	(value.role === "system" || value.role === "developer") &&
	typeof value.content === "string"

const splitOpenAISystemItems = (
	items: ReadonlyArray<unknown>,
	dynamicText: string,
): Array<JsonObject> | undefined => {
	const suffix = `\n\n${dynamicText}`
	let changed = false
	const nextItems: Array<JsonObject> = []
	for (const item of items) {
		if (
			!changed &&
			isOpenAISystemMessageItem(item) &&
			item.content.length > suffix.length &&
			item.content.endsWith(suffix)
		) {
			changed = true
			const staticText = item.content.slice(0, item.content.length - suffix.length)
			nextItems.push({ ...item, content: staticText }, { role: item.role, content: dynamicText })
			continue
		}
		if (isJsonObject(item)) {
			nextItems.push(item)
		}
	}
	return changed ? nextItems : undefined
}

/**
 * When `pi-ai` collapses a trailing dynamic `SessionSystemContext` message into the
 * single leading system block for models without mid-conversation system messages,
 * split the static head back into its own block/item so the shared prefix remains
 * byte-identical across sessions with different dynamic contexts.
 */
export const splitCollapsedSystemPayload = (
	model: Model<Api>,
	payload: unknown,
	dynamicText: string,
): JsonObject | undefined => {
	if (dynamicText.length === 0 || !isJsonObject(payload)) {
		return undefined
	}
	if (model.api === "anthropic-messages") {
		const rawSystem = payload.system
		if (!Array.isArray(rawSystem) || rawSystem.length === 0) {
			return undefined
		}
		const suffix = `\n\n${dynamicText}`
		let changed = false
		const nextSystem: Array<JsonObject> = []
		for (const block of rawSystem) {
			if (
				!changed &&
				isAnthropicSystemTextBlock(block) &&
				block.text.length > suffix.length &&
				block.text.endsWith(suffix)
			) {
				changed = true
				const staticText = block.text.slice(0, block.text.length - suffix.length)
				nextSystem.push(
					{
						type: "text",
						text: staticText,
						...(block.cache_control === undefined ? {} : { cache_control: block.cache_control }),
					},
					{
						type: "text",
						text: dynamicText,
					},
				)
				continue
			}
			if (isJsonObject(block)) {
				nextSystem.push(block)
			}
		}
		return changed ? { ...payload, system: nextSystem } : undefined
	}
	if (
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses" ||
		model.api === "openai-codex-responses"
	) {
		if (!Array.isArray(payload.input) || payload.input.length === 0) {
			return undefined
		}
		const nextInput = splitOpenAISystemItems(payload.input, dynamicText)
		return nextInput === undefined ? undefined : { ...payload, input: nextInput }
	}
	if (model.api === "openai-completions") {
		if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
			return undefined
		}
		const nextMessages = splitOpenAISystemItems(payload.messages, dynamicText)
		return nextMessages === undefined ? undefined : { ...payload, messages: nextMessages }
	}
	return undefined
}

/**
 * Pi Durable extension wiring static/dynamic prompt cache splitting on live turns:
 * - `beforeRequest` places `SessionSystemContext` strictly after the static leading
 *   system prefix at a fixed index so prior turns stay append-only in the cache.
 * - `beforeProviderRequest` keeps collapsed provider system blocks split into a
 *   cached static head and a dynamic session tail across Anthropic and OpenAI wire APIs.
 */
export const promptCacheExtension = (): Extension =>
	defineExtension({
		name: "checkfu-prompt-cache",
		hooks: [
			hook(GenerationTask, {
				async beforeRequest(request, api, context) {
					const stored = await api.snapshot(SessionSystemContext, context)
					if (stored === undefined || stored.text.length === 0) {
						return undefined
					}
					return {
						messages: injectDynamicSystemContext(request.messages, stored.text, stored.updated_at),
					}
				},
				async beforeProviderRequest(request, api, context) {
					const stored = await api.snapshot(SessionSystemContext, context)
					if (stored === undefined || stored.text.length === 0) {
						return undefined
					}
					const split = splitCollapsedSystemPayload(request.model, request.payload, stored.text)
					return split === undefined ? undefined : { payload: split }
				},
			}),
		],
	})
