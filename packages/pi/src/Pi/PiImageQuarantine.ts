import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	ImageContent,
	Model,
	TextContent,
} from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { logWarning } from "../Log.ts"
import { providerFailureStatus } from "../Providers/ProviderFailures.ts"

/** What the model reads in place of an image its provider refused. */
export const REJECTED_IMAGE_TEXT =
	"[An image was here. The model provider could not read it, so it was left out.]"

/** The most images remembered as refused; the oldest is forgotten first. */
const MAX_QUARANTINED_IMAGES = 256

const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422])

/** True for a request the provider refused because of an image in it, before it produced anything. */
const isImageRejection = (message: AssistantMessage): boolean => {
	if (message.stopReason !== "error") {
		return false
	}
	const status = providerFailureStatus(message)
	const text = message.errorMessage?.toLowerCase() ?? ""
	return (
		status !== undefined &&
		REFUSED_STATUSES.has(status) &&
		(text.includes("image") || text.includes("media_type") || text.includes("media type"))
	)
}

const imageKey = ({ mimeType, data }: ImageContent): string =>
	`${mimeType}:${data.length}:${data.slice(0, 64)}:${data.slice(-64)}`

type Block = TextContent | ImageContent

const isImage = (block: Block): block is ImageContent => block.type === "image"

/** The images a request carries, in user messages and tool results. */
const imagesIn = (context: Context): Array<ImageContent> =>
	context.messages.flatMap((message) =>
		(message.role === "user" || message.role === "toolResult") &&
		typeof message.content !== "string"
			? message.content.filter(isImage)
			: [],
	)

/** The request with every image `drop` names replaced by a line of text. */
const withoutImages = (context: Context, drop: (image: ImageContent) => boolean): Context => {
	const replace = (content: ReadonlyArray<Block>): Array<Block> =>
		content.map((block) =>
			isImage(block) && drop(block) ? { type: "text", text: REJECTED_IMAGE_TEXT } : block,
		)
	return {
		...context,
		messages: context.messages.map((message) =>
			(message.role === "user" || message.role === "toolResult") &&
			typeof message.content !== "string" &&
			message.content.some(isImage)
				? { ...message, content: replace(message.content) }
				: message,
		),
	}
}

/**
 * Decorates a `MutableModels` registry so that one image a provider cannot read does not fail every later request
 * that still carries it. A request the provider refuses over an image, before streaming anything, is sent once more
 * with its images replaced by text. Those images are remembered and left out of later requests, so the refusal costs
 * one request, not one per turn.
 */
export const dropRejectedImages = (models: MutableModels, sessionId: string): MutableModels => {
	const quarantined = new Set<string>()
	const remember = (images: ReadonlyArray<ImageContent>) => {
		for (const image of images) {
			quarantined.delete(imageKey(image))
			quarantined.add(imageKey(image))
		}
		for (const oldest of quarantined) {
			if (quarantined.size <= MAX_QUARANTINED_IMAGES) {
				break
			}
			quarantined.delete(oldest)
		}
	}
	const sending = <TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		start: (context: Context) => AssistantMessageEventStream,
	): AssistantMessageEventStream => {
		const known =
			quarantined.size === 0
				? context
				: withoutImages(context, (image) => quarantined.has(imageKey(image)))
		const images = imagesIn(known)
		if (images.length === 0) {
			return start(known)
		}
		const output = createAssistantMessageEventStream()
		void (async () => {
			try {
				const held: Array<AssistantMessageEvent> = []
				let streaming = false
				let refused = false
				for await (const event of start(known)) {
					if (streaming) {
						output.push(event)
					} else if (event.type === "start") {
						held.push(event)
					} else if (event.type === "error" && isImageRejection(event.error)) {
						refused = true
					} else {
						streaming = true
						for (const earlier of held) {
							output.push(earlier)
						}
						output.push(event)
					}
				}
				if (refused) {
					remember(images)
					logWarning("pi model request retried without images", {
						session_id: sessionId,
						provider: model.provider,
						model: model.id,
						images: images.length,
					})
					for await (const event of start(withoutImages(known, () => true))) {
						output.push(event)
					}
				}
			} finally {
				output.end()
			}
		})()
		return output
	}
	const guarded: MutableModels = {
		...models,
		streamSimple: (model, context, options) =>
			sending(model, context, (sent) => models.streamSimple(model, sent, options)),
		stream: (model, context, options) =>
			sending(model, context, (sent) => models.stream(model, sent, options)),
		completeSimple: (model, context, options) =>
			guarded.streamSimple(model, context, options).result(),
		complete: (model, context, options) => guarded.stream(model, context, options).result(),
	}
	return guarded
}
