import type { Api, CacheRetention, Message, Model } from "@earendil-works/pi-ai"
import { contentText } from "@earendil-works/pi-ai/utils/text"
import { GenerationTask, defineExtension, hook } from "@earendil-works/pi-durable"
import type { Extension, JsonObject } from "@earendil-works/pi-durable"
import { SessionSystemContext } from "./PiDocRegistry.ts"

const FNV1A_64_OFFSET = 0xcb_f2_9c_e4_84_22_23_25n
const FNV1A_64_PRIME = 0x01_00_00_00_01_b3n
const FNV1A_64_MASK = 0xff_ff_ff_ff_ff_ff_ff_ffn
const encoder = new TextEncoder()

/**
 * Request long prompt-cache retention (`1h` on Anthropic, `24h` on OpenAI) where
 * the provider supports it; `pi-ai` falls back automatically for providers that do not.
 */
export const PROMPT_CACHE_RETENTION: CacheRetention = "long"

export const hashPromptPrefix = (text: string): string => {
	let hash = FNV1A_64_OFFSET
	for (const byte of encoder.encode(text)) {
		hash ^= BigInt(byte)
		hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK
	}
	return hash.toString(16).padStart(16, "0")
}

/**
 * Counts the contiguous leading `system` messages produced by Pi Durable for the
 * agent version's static head (instructions, static extension sections, and tool declarations).
 */
export const leadingSystemMessageCount = (messages: ReadonlyArray<Message>): number => {
	let count = 0
	while (count < messages.length && messages[count]?.role === "system") {
		count += 1
	}
	return count
}

/**
 * Canonically serializes the static leading system prefix (content, sorted sections,
 * and tool declarations — excluding volatile timestamps) so two runs of the same
 * agent version can be compared byte-for-byte.
 */
export const serializeStablePromptPrefix = (messages: ReadonlyArray<Message>): string => {
	const headCount = leadingSystemMessageCount(messages)
	const stableEntries = messages.slice(0, headCount).map((message) => {
		if (message.role !== "system") {
			return null
		}
		const sections =
			message.sections === undefined
				? undefined
				: Object.fromEntries(
						Object.entries(message.sections).toSorted(([a], [b]) => a.localeCompare(b)),
					)
		return {
			role: message.role,
			content: contentText(message.content),
			...(sections === undefined ? {} : { sections }),
			...(message.toolsAdded === undefined ? {} : { toolsAdded: message.toolsAdded }),
			...(message.toolsRemoved === undefined ? {} : { toolsRemoved: message.toolsRemoved }),
		}
	})
	return JSON.stringify(stableEntries)
}

/**
 * Splits dynamic session context after the static leading system head while keeping
 * its position fixed across turns so multi-turn conversation prefixes stay append-only.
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
	return [
		...messages.slice(0, insertAt),
		{
			role: "system",
			content: dynamicText,
			timestamp,
		},
		...messages.slice(insertAt),
	]
}

interface AnthropicSystemTextBlock {
	readonly type: "text"
	readonly text: string
	readonly cache_control?: { readonly type: "ephemeral"; readonly ttl?: "1h" | "5m" }
}

const isJsonObject = (value: unknown): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const isAnthropicSystemTextBlock = (value: unknown): value is AnthropicSystemTextBlock =>
	isJsonObject(value) && value.type === "text" && typeof value.text === "string"

/**
 * When `pi-ai` collapses a trailing dynamic `SessionSystemContext` message into the
 * single `params.system` block for models without mid-conversation system messages,
 * split the static head back into its own cached block so the shared prefix remains
 * byte-identical across sessions with different dynamic contexts.
 */
export const splitAnthropicSystemPayload = (
	model: Model<Api>,
	payload: unknown,
	dynamicText: string,
): JsonObject | undefined => {
	if (model.api !== "anthropic-messages" || dynamicText.length === 0 || !isJsonObject(payload)) {
		return undefined
	}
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

/**
 * Pi Durable extension wiring static/dynamic prompt cache splitting on live turns:
 * - `beforeRequest` places `SessionSystemContext` strictly after the static leading
 *   system prefix at a fixed index so prior turns stay append-only in the cache.
 * - `beforeProviderRequest` keeps Anthropic's collapsed `params.system` split into
 *   a cached static head block and an uncached dynamic tail block.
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
					if (request.model.api !== "anthropic-messages") {
						return undefined
					}
					const stored = await api.snapshot(SessionSystemContext, context)
					if (stored === undefined || stored.text.length === 0) {
						return undefined
					}
					const split = splitAnthropicSystemPayload(request.model, request.payload, stored.text)
					return split === undefined ? undefined : { payload: split }
				},
			}),
		],
	})
