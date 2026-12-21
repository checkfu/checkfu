import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript"
import { makePreviewEvents } from "../Protocol/PreviewEvents.ts"
import type { PreviewPacket, PreviewRequest } from "../Protocol/PreviewEvents.ts"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"

/** Wraps a model event stream to publish live thinking and text preview packets as deltas arrive. */
export const observeSessionPreviews = (
	source: AssistantMessageEventStream,
	sessionId: string,
	request: PreviewRequest,
	publish: (packet: PreviewPacket) => void,
	onCommand?: (turn: number, name: string) => void,
): AssistantMessageEventStream => {
	const original = source[Symbol.asyncIterator].bind(source)
	source[Symbol.asyncIterator] = async function* () {
		const events = makePreviewEvents(sessionId, request, publish)
		for await (const event of { [Symbol.asyncIterator]: original }) {
			switch (event.type) {
				case "toolcall_start":
				case "toolcall_delta": {
					const tool = event.partial.content[event.contentIndex]
					if (
						tool?.type === "toolCall" &&
						(tool.name === "bash" || tool.name === "process_start")
					) {
						onCommand?.(request.turn, tool.name)
					}
					break
				}
				case "thinking_start":
					events.start("agent.thinking", event.partial.timestamp)
					break
				case "text_start":
					events.start("agent.message", event.partial.timestamp)
					break
				case "text_delta":
					events.start("agent.message", event.partial.timestamp)
					events.text(event.contentIndex, event.delta, event.partial.timestamp)
					break
				default:
					break
			}
			yield event
		}
	}
	return source
}

/** Decorates a `MutableModels` registry so non-subagent `streamSimple` calls emit live preview packets. */
export const previewModelRequests = (
	models: MutableModels,
	sessionId: string,
	request: () => PreviewRequest | undefined,
	publish: (packet: PreviewPacket) => void,
	onCommand?: (turn: number, name: string) => void,
): MutableModels => ({
	...models,
	streamSimple: (model, context, options) => {
		const owner = request()
		const seen = new Set<string>()
		const source = models.streamSimple(model, context, options)
		return owner === undefined
			? source
			: observeSessionPreviews(source, sessionId, owner, publish, (turn, name) => {
					if (seen.has(name)) {
						return
					}
					seen.add(name)
					if (
						(context.tools ?? getCurrentTools(context.messages)).some((tool) => tool.name === name)
					) {
						onCommand?.(turn, name)
					}
				})
	},
})
