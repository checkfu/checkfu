import type {
	JsonSessionEventPreview as SessionEventPreview,
	JsonSessionStreamEvent as SessionStreamEvent,
	JsonTextBlock as TextBlock,
} from "./generated/FetchBindings.ts"
import type { JsonSessionEvent, JsonSessionEventPreview } from "./Checkfu.ts"
import type { UnknownSessionEventJson } from "./SseStream.ts"

export interface SessionMessagePreview {
	readonly id: string
	readonly type: "agent.message"
	readonly settled?: true
	readonly content: Readonly<Record<number, TextBlock | undefined>>
}

/** Accumulate the content of one assistant message by block index. */
export const accumulateSessionEvent = (
	preview: SessionMessagePreview | undefined,
	event: SessionStreamEvent | JsonSessionEvent | JsonSessionEventPreview | UnknownSessionEventJson,
): SessionMessagePreview | undefined => {
	switch (event.type) {
		case "event_start":
			return event.event.type === "agent.message"
				? { id: event.event.id, type: event.event.type, content: {} }
				: preview
		case "event_delta":
			return appendDelta(preview, event)
		case "agent.message":
			return { id: event.id, type: event.type, content: event.content, settled: true }
		case "span.model_request_end":
			return event.is_error !== true || preview?.settled === true ? preview : undefined
		case "session.error":
			return event.error.retry_status.type === "retrying" || preview?.settled === true
				? preview
				: undefined
		case "user.interrupt":
		case "session.status_idle":
		case "session.status_terminated":
		case "session.archived":
			return preview?.settled === true ? preview : undefined
		default:
			return preview
	}
}

const appendDelta = (
	preview: SessionMessagePreview | undefined,
	event: Extract<SessionEventPreview, { readonly type: "event_delta" }>,
): SessionMessagePreview | undefined => {
	if (preview?.id !== event.event_id || preview.settled === true) {
		return preview
	}
	const { index, content } = event.delta
	return {
		...preview,
		content: {
			...preview.content,
			[index]: { type: "text", text: (preview.content[index]?.text ?? "") + content.text },
		},
	}
}
