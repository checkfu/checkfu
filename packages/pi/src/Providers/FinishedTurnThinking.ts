import type { Model, TranscriptContext } from "@earendil-works/pi-ai"

/**
 * Newer Claude models refuse thinking that comes back after the request's tools or prompt changed. Direct Anthropic
 * and OpenRouter's named models ask the API to drop such thinking; the other routes to Claude cannot be relied on to
 * pass that setting.
 */
const mayRefuseThinking = (model: Model<"anthropic-messages">): boolean =>
	model.id.toLowerCase().includes("claude") &&
	model.provider !== "anthropic" &&
	(model.provider !== "openrouter" || model.id.startsWith("~")) &&
	model.compat?.supportsMidConvoEffort !== true

/**
 * Leaves the thinking of finished turns out of a request on those routes. All of it before the last user message
 * goes, because the API accepts thinking without its oldest blocks but not with one missing in between.
 */
export const withoutFinishedThinking = (
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
): TranscriptContext => {
	if (!mayRefuseThinking(model)) {
		return context
	}
	const turnStart = context.messages.map(({ role }) => role).lastIndexOf("user")
	return {
		...context,
		messages: context.messages.map((message, index) =>
			index < turnStart && message.role === "assistant"
				? { ...message, content: message.content.filter(({ type }) => type !== "thinking") }
				: message,
		),
	}
}
