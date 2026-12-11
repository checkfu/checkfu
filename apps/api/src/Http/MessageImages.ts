import type { File } from "@checkfu/domain/File"
import { FileId } from "@checkfu/domain/File"
import type { MessageImage, SessionId } from "@checkfu/domain/Session"
import { deepSeekDirectAcceptsImages, resolveHarnessModel } from "@checkfu/harnesses/providers"
import type { ProviderSpec } from "@checkfu/harnesses/providers"
import { MAX_IMAGE_INPUT_BYTES, harnessAcceptsImages } from "@checkfu/harnesses/session-protocol"
import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { DEFAULT_WORKSPACE_ID, IMAGE_MEDIA_TYPES, MAX_MESSAGE_IMAGES } from "@checkfu/sdk/Schemas"
import type { ImageMediaType, InputBlock, TextBlock, WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as Context from "effect/Context"
import type * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import type { makeStoreFile } from "../Files/StoreFile.ts"
import { resolveCatalogModel } from "../Pi/PiCatalog.ts"
import { idempotentId, reject, reusedKey } from "./HttpHelpers.ts"
import { MessageImageAccess } from "./MessageImageAccess.ts"
import { ModelImageSupport } from "./ModelImageSupport.ts"

const utf8 = new TextEncoder()
const IMAGE_OVERHEAD_BYTES = 64

const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3)

const isImageMediaType = (value: string): value is ImageMediaType =>
	(IMAGE_MEDIA_TYPES as ReadonlyArray<string>).includes(value)

const EXTENSIONS: Record<ImageMediaType, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
}

/** At least the JSON size the harness measures for this text with these images. */
export const imageInputBytes = (text: string, imageBytes: ReadonlyArray<number>): number =>
	utf8.encode(JSON.stringify(text)).byteLength +
	IMAGE_OVERHEAD_BYTES +
	imageBytes.reduce((sum, size) => sum + base64Length(size) + IMAGE_OVERHEAD_BYTES, 0)

export const tooLargeMessage = (where: string, bytes: number) =>
	`${where} takes ${bytes} bytes as JSON with its images in base64; at most ${MAX_IMAGE_INPUT_BYTES} fit. Send fewer or smaller images.`

/** The text one turn reads from the messages it takes, as the harness call joins it. */
export const turnText = (messages: ReadonlyArray<string>): string =>
	messages.filter((text) => text !== "").join("\n")

export const queuedImagesTooLarge = (
	messages: ReadonlyArray<string>,
	imageBytes: ReadonlyArray<number>,
): string | undefined => {
	const bytes = imageInputBytes(turnText(messages), imageBytes)
	return bytes <= MAX_IMAGE_INPUT_BYTES
		? undefined
		: `The next turn reads the queued messages together with this one: ${bytes} bytes as JSON with their images in base64, and at most ${MAX_IMAGE_INPUT_BYTES} fit. Wait for the running turn to finish, or send fewer or smaller images.`
}

export interface ImageIntake {
	readonly digest: Digest.Digest["Service"]
	readonly files: Context.Service.Shape<typeof File>
	readonly storeFile: Effect.Success<typeof makeStoreFile>
}

interface PendingImage {
	readonly media_type: ImageMediaType
	readonly size: number
	readonly file_id?: string
	readonly bytes?: Uint8Array
}

export const splitImages = Effect.fn("MessageImages.split")(function* (
	intake: ImageIntake,
	blocks: ReadonlyArray<InputBlock>,
	where: string,
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) {
	const text: Array<TextBlock> = []
	const pending: Array<PendingImage> = []
	for (const block of blocks) {
		if (block.type === "text") {
			text.push(block)
			continue
		}
		if (pending.length === MAX_MESSAGE_IMAGES) {
			return yield* reject(400, `${where} has more than ${MAX_MESSAGE_IMAGES} images.`)
		}
		const source = block.source
		if (source.type === "base64") {
			const decoded = Base64.decode(source.data)
			if (Result.isFailure(decoded) || decoded.success.byteLength === 0) {
				return yield* reject(400, `${where} has an image whose data is not valid base64.`)
			}
			pending.push({
				media_type: source.media_type,
				size: decoded.success.byteLength,
				bytes: decoded.success,
			})
			continue
		}
		const fileId = FileId.make(source.file_id)
		const access = yield* MessageImageAccess
		if (!(yield* access.canRead(fileId))) {
			return yield* reject(404, `File ${fileId} not found.`)
		}
		const state = yield* intake.files.get(fileId)
		if (state.status !== "ready" || state.workspace_id !== workspaceId) {
			return yield* reject(404, `File ${source.file_id} not found.`)
		}
		const mediaType = state.content_type.split(";", 1)[0]?.trim().toLowerCase() ?? ""
		if (!isImageMediaType(mediaType)) {
			return yield* reject(
				400,
				`File ${source.file_id} is ${state.content_type}, not a PNG, JPEG, GIF or WebP image.`,
			)
		}
		pending.push({ media_type: mediaType, size: state.size, file_id: source.file_id })
	}
	return { text, pending }
})

export const checkImageBytes = (
	where: string,
	text: string,
	pending: ReadonlyArray<{ readonly size: number }>,
) => {
	const bytes = imageInputBytes(
		text,
		pending.map(({ size }) => size),
	)
	return bytes > MAX_IMAGE_INPUT_BYTES ? reject(400, tooLargeMessage(where, bytes)) : Effect.void
}

export const storeImages = Effect.fn("MessageImages.store")(function* (
	intake: ImageIntake,
	pending: ReadonlyArray<PendingImage>,
	scope: readonly [sessionId: SessionId, ...coordinates: ReadonlyArray<unknown>],
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) {
	const images: Array<MessageImage> = []
	for (const [index, image] of pending.entries()) {
		if (image.file_id !== undefined) {
			images.push({ file_id: image.file_id, media_type: image.media_type })
			continue
		}
		const bytes = image.bytes ?? new Uint8Array()
		const id = FileId.make(
			(yield* idempotentId(intake.digest, "file", ["message-image", ...scope, index])).slice(
				0,
				"file_".length + 32,
			),
		)
		const access = yield* MessageImageAccess
		if (!(yield* access.admitUpload(scope[0], id))) {
			return yield* reject(503, "Image storage is unavailable. Retry the request.")
		}
		const outcome = yield* intake
			.storeFile({
				id,
				workspace_id: workspaceId,
				filename: `image-${index + 1}.${EXTENSIONS[image.media_type]}`,
				content_type: image.media_type,
				origin: null,
				body: Stream.succeed(bytes),
				size: bytes.byteLength,
			})
			.pipe(
				Effect.catchTag("FileStoreError", (error) =>
					Effect.andThen(
						Effect.logError("Image storage failed", error),
						reject(503, "Image storage is unavailable. Retry the request."),
					),
				),
			)
		if (outcome._tag === "Taken") {
			return yield* reusedKey
		}
		if (outcome._tag !== "Stored") {
			return yield* reject(503, "Saving an image took too long; retry the request.")
		}
		images.push({ file_id: id, media_type: image.media_type })
	}
	return images
})

export type ImageInputSource = Parameters<typeof harnessAcceptsImages>[1]

export type ImageInputSupport =
	| { readonly supported: true }
	| { readonly supported: false; readonly reason: "harness" | "model" }
	| { readonly supported: null }

export const checkImageInputSupport = Effect.fn("MessageImages.checkSupport")(function* (
	harness: string,
	modelId: string,
	source: ImageInputSource,
	customProviders: ReadonlyArray<ProviderSpec>,
	canReadImages?: (provider: string, model: string) => Effect.Effect<boolean | null>,
): Effect.fn.Return<ImageInputSupport> {
	if (!harnessAcceptsImages(harness, source) || !isAgentHarness(harness)) {
		return { supported: false, reason: "harness" }
	}
	const resolved = resolveHarnessModel(
		harness,
		modelId,
		resolveCatalogModel(modelId, customProviders),
		customProviders,
	)
	if (resolved === null) {
		return { supported: false, reason: "model" }
	}
	if (resolved.provider === "deepseek") {
		return deepSeekDirectAcceptsImages(resolved.modelId)
			? { supported: true }
			: { supported: false, reason: "model" }
	}
	const checkModel = canReadImages ?? (yield* ModelImageSupport)
	const supported = yield* checkModel(resolved.provider, resolved.modelId)
	if (supported === null) {
		return { supported: null }
	}
	return supported ? { supported: true } : { supported: false, reason: "model" }
})

export const requireImageInput = (
	harness: string,
	modelId: string,
	source: ImageInputSource,
	customProviders: ReadonlyArray<ProviderSpec>,
	canReadImages?: (provider: string, model: string) => Effect.Effect<boolean | null>,
) =>
	Effect.gen(function* () {
		const outcome = yield* checkImageInputSupport(
			harness,
			modelId,
			source,
			customProviders,
			canReadImages,
		)
		if (outcome.supported === true) {
			return
		}
		if (outcome.supported === null) {
			return yield* reject(503, "Image capability could not be checked. Retry the request.")
		}
		if (outcome.reason === "harness") {
			const input = source === "user_message" ? "user messages" : "custom tool results"
			return yield* reject(
				400,
				`The ${harness} harness does not accept images in ${input}. Send text or choose a harness that supports image input there.`,
			)
		}
		return yield* reject(
			400,
			`The model "${modelId}" does not accept images. Choose a model with image input or send text only.`,
		)
	})
