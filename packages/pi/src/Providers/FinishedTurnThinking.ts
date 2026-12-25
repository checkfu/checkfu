import type {
	Message as PiMessage,
	Model,
	StreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai"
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

interface RunningTurnRequest {
	readonly context: TranscriptContext
	readonly onPayload: PayloadHook | undefined
}

type TurnOpening = PiMessage & { readonly opensRunningTurn?: true }

/**
 * Marks the message that opened the running turn when a later message joined that turn. Without a mark the last
 * user message opened it: a turn that stopped at a limit after a tool call leaves the same messages as a turn that
 * was steered, so only the engine can tell them apart.
 */
export const withRunningTurnMarked = (
	messages: ReadonlyArray<PiMessage>,
	openedAt: number,
): ReadonlyArray<PiMessage> | undefined => {
	const opening = messages.findLastIndex(
		({ role, timestamp }) => role === "user" && timestamp === openedAt,
	)
	const joined = messages.findLastIndex(({ role }) => role === "user") > opening
	return opening === -1 || !joined
		? undefined
		: messages.map((message, index): TurnOpening =>
				index === opening ? { ...message, opensRunningTurn: true } : message,
			)
}

const runningTurnStart = (messages: ReadonlyArray<TurnOpening>): number => {
	const marked = messages.findLastIndex(({ opensRunningTurn }) => opensRunningTurn === true)
	return marked === -1 ? messages.findLastIndex(({ role }) => role === "user") : marked
}

/**
 * Where the prompt and tools of this request began to apply. A model that cannot take a later change in its place
 * gets it in the request's own prompt and tools, so all thinking before the change was made under other ones.
 */
const lastPromptChange = (
	{ compat }: Model<"anthropic-messages">,
	messages: ReadonlyArray<PiMessage>,
): number =>
	compat?.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolChanges === true
		? -1
		: messages.findLastIndex(({ role }) => role === "system")

/**
 * The first request of the last finished turn wrote the cache at the message that opened that turn, and nothing
 * before it has changed since. A breakpoint there lets this request read it, however long the turn became.
 * `repliesInTurn` is how many replies the running turn already has.
 */
const withFinishedTurnCached = (request: ClaudeRequest, repliesInTurn: number): ClaudeRequest => {
	const { messages, system = [], tools = [] } = request
	const blocks = messages.flatMap(blocksOf)
	const cacheControl = blocks.at(-1)?.cache_control
	const breakpoints = [...system, ...tools, ...blocks].filter(
		({ cache_control }) => cache_control !== undefined,
	).length
	if (cacheControl === undefined || breakpoints >= BREAKPOINT_LIMIT) {
		return request
	}
	const replies = messages.flatMap(({ role }, index) => (role === "assistant" ? [index] : []))
	const finished = replies.slice(0, replies.length - repliesInTurn)
	const opening = finished.findLast((reply, at) => {
		const asked = messages.slice((finished[at - 1] ?? -1) + 1, reply)
		return !asked.flatMap(blocksOf).some(({ type }) => type === "tool_result")
	})
	return opening === undefined
		? request
		: {
				...request,
				messages: messages.map((message, index) =>
					index === opening - 1 ? withBreakpoint(message, cacheControl) : message,
				),
			}
}

/**
 * A request on those routes carries the thinking of the running turn only, and of that only what followed the last
 * change of the prompt or the tools. All thinking before that point goes, because the API accepts thinking without
 * its oldest blocks but not with one missing in between.
 */
export const withoutFinishedThinking = (
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	next?: PayloadHook,
): RunningTurnRequest => {
	if (!mayRefuseThinking(model)) {
		return { context, onPayload: next }
	}
	const { messages } = context
	const start = runningTurnStart(messages)
	const keptFrom = Math.max(start, lastPromptChange(model, messages))
	const repliesInTurn = messages.slice(start).filter(({ role }) => role === "assistant").length
	return {
		context: {
			...context,
			messages: messages.map((message, index) =>
				index < keptFrom && message.role === "assistant"
					? { ...message, content: message.content.filter(({ type }) => type !== "thinking") }
					: message,
			),
		},
		onPayload: async (payload, sentTo) => {
			const cached = isClaudeRequest(payload)
				? withFinishedTurnCached(payload, repliesInTurn)
				: undefined
			const replaced = await next?.(cached ?? payload, sentTo)
			return replaced === undefined ? cached : replaced
		},
	}
}
