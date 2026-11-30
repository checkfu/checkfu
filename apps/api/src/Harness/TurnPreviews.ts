import { modelEventId } from "@checkfu/domain/Session/Session.id"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import type { SessionEventPreview, SessionPreviewType } from "@checkfu/sdk/Api"

export interface PreviewRequest {
	readonly turn: number
	readonly segment: number
}

export interface PreviewPacket {
	readonly event: SessionEventPreview
	readonly offset: number
	readonly request: PreviewRequest
}

export interface RuntimeResponsePreview {
	readonly startedAt: number
	readonly text: (part: number, delta: string) => void
	readonly thinking: () => void
	readonly matches: (text: string) => boolean
}

export type StartRuntimePreview = (
	operation: string,
	timestamp?: number,
) => RuntimeResponsePreview | undefined

export const makeTurnPreviews = (session: string, publish: (packet: PreviewPacket) => void) => {
	const owners = new Map<string, PreviewRequest>()
	let lastStamp = 0
	const response: StartRuntimePreview = (operation, timestamp) => {
		const request = owners.get(operation)
		if (request === undefined) {
			return undefined
		}
		const startedAt = timestamp ?? Math.max(Date.now(), lastStamp + 1)
		lastStamp = Math.max(lastStamp, startedAt)
		const active = () => owners.get(operation) === request
		const ids = new Map<SessionPreviewType, string>()
		const parts = new Map<number, { readonly index: number; text: string }>()
		let size = 0
		let offset = 0
		let clipped = false
		const start = (type: SessionPreviewType) => {
			const existing = ids.get(type)
			if (existing !== undefined) {
				return existing
			}
			const id = modelEventId(session, request.turn, startedAt, type)
			ids.set(type, id)
			publish({ request, offset: 0, event: { type: "event_start", event: { id, type } } })
			return id
		}
		return {
			startedAt,
			matches: (text) =>
				size > 0 &&
				[...parts.values()].map((part) => part.text).join("") ===
					truncateText(text, MAX_MESSAGE_TEXT_LENGTH),
			thinking: () => {
				if (active()) {
					start("agent.thinking")
				}
			},
			text: (part, delta) => {
				if (!active() || delta.length === 0) {
					return
				}
				const text = truncateText(delta, MAX_MESSAGE_TEXT_LENGTH - size)
				clipped ||= text.length < delta.length
				size = clipped ? MAX_MESSAGE_TEXT_LENGTH : size + text.length
				if (text.length === 0) {
					return
				}
				const id = start("agent.message")
				const block = parts.get(part) ?? { index: parts.size, text: "" }
				block.text += text
				parts.set(part, block)
				offset += 1
				publish({
					request,
					offset,
					event: {
						type: "event_delta",
						event_id: id,
						delta: { type: "content_delta", index: block.index, content: { type: "text", text } },
					},
				})
			},
		}
	}
	return {
		start: (operation: string, turn: number, segment: number, signal: AbortSignal) => {
			const request = { turn, segment }
			const close = () => {
				if (owners.get(operation) === request) {
					owners.delete(operation)
				}
				signal.removeEventListener("abort", close)
			}
			if (!signal.aborted) {
				owners.set(operation, request)
				signal.addEventListener("abort", close, { once: true })
			}
			return close
		},
		response,
	}
}
