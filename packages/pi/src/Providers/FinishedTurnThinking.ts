import type { Model, StreamOptions } from "@earendil-works/pi-ai"
import * as Schema from "effect/Schema"

type PayloadHook = NonNullable<StreamOptions["onPayload"]>

const Block = Schema.Struct({
	type: Schema.optional(Schema.String),
	text: Schema.optional(Schema.String),
	cache_control: Schema.optional(
		Schema.Struct({ type: Schema.String, ttl: Schema.optional(Schema.String) }),
	),
})
type Block = typeof Block.Type

const Message = Schema.Struct({
	role: Schema.String,
	content: Schema.Union([Schema.String, Schema.Array(Block)]),
})
type Message = typeof Message.Type

/** The parts of a built request that this rule reads. Checking a request leaves its other fields in place. */
const ClaudeRequest = Schema.Struct({
	system: Schema.optional(Schema.Array(Block)),
	tools: Schema.optional(Schema.Array(Block)),
	messages: Schema.Array(Message),
})
type ClaudeRequest = typeof ClaudeRequest.Type
const isClaudeRequest = Schema.is(ClaudeRequest)

/** The API reads at most this many cache breakpoints in one request. */
const BREAKPOINT_LIMIT = 4

/**
 * Newer Claude models refuse thinking that comes back after the request's tools or prompt changed. Direct Anthropic
 * and OpenRouter's named models ask the API to drop such thinking; the other routes to a model whose id contains
 * "claude" cannot be relied on to pass that setting.
 */
const mayRefuseThinking = (model: Model<"anthropic-messages">): boolean =>
	model.id.toLowerCase().includes("claude") &&
	model.provider !== "anthropic" &&
	(model.provider !== "openrouter" || model.id.startsWith("~")) &&
	model.compat?.supportsMidConvoEffort !== true

const blocksOf = ({ content }: Message): ReadonlyArray<Block> =>
	typeof content === "string" ? [{ type: "text", text: content }] : content

const withBreakpoint = (message: Message, cacheControl: Block["cache_control"]): Message => ({
	...message,
	content: blocksOf(message).map((block, index, blocks) =>
		index === blocks.length - 1 ? { ...block, cache_control: cacheControl } : block,
	),
})

/**
 * A turn opens with the caller's messages that answer no tool call, and the API counts everything up to the next
 * such messages as that turn. The thinking of finished turns goes, all of it, because the API accepts thinking
 * without its oldest blocks but not with one missing in between. That changes the finished turn's bytes once, so
 * the place where the last finished turn opened gets a cache breakpoint: the request that opened it wrote the cache
 * there, and nothing before it has changed since.
 */
const finishedTurns = (request: ClaudeRequest): ClaudeRequest => {
	const { messages, system = [], tools = [] } = request
	const opened = messages.flatMap((message, index) => {
		const next = messages[index + 1]
		if (message.role === "assistant" || (next !== undefined && next.role !== "assistant")) {
			return []
		}
		const first = messages.findLastIndex(({ role }, at) => at < index && role === "assistant") + 1
		const asked = messages.slice(first, index + 1).flatMap(blocksOf)
		return asked.some(({ type }) => type === "tool_result") ? [] : [index]
	})
	const running = opened.at(-1)
	if (running === undefined) {
		return request
	}
	const conversation = messages.flatMap(blocksOf)
	const cacheControl = conversation.at(-1)?.cache_control
	const breakpoints = [...system, ...tools, ...conversation].filter(
		({ cache_control }) => cache_control !== undefined,
	).length
	const last =
		cacheControl === undefined || breakpoints >= BREAKPOINT_LIMIT ? undefined : opened.at(-2)
	return {
		...request,
		messages: messages.flatMap((message, index) => {
			if (index === last) {
				return [withBreakpoint(message, cacheControl)]
			}
			if (index > running || message.role !== "assistant" || typeof message.content === "string") {
				return [message]
			}
			const content = message.content.filter(
				({ type }) => type !== "thinking" && type !== "redacted_thinking",
			)
			return content.length === 0 ? [] : [{ ...message, content }]
		}),
	}
}

/** Sends a request on those routes with the thinking of the turn in progress only. */
export const withoutFinishedThinking = (
	model: Model<"anthropic-messages">,
	next?: PayloadHook,
): PayloadHook | undefined =>
	mayRefuseThinking(model)
		? async (payload, sentTo) => {
				const rewritten = isClaudeRequest(payload) ? finishedTurns(payload) : undefined
				const replaced = await next?.(rewritten ?? payload, sentTo)
				return replaced === undefined ? rewritten : replaced
			}
		: next
