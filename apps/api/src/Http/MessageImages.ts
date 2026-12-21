import { FileId } from "@checkfu/domain/File"
import type { MessageImage, SessionId } from "@checkfu/domain/Session"
import { resolveModelSpecifier } from "@checkfu/pi/providers"
import type { ProviderSpec } from "@checkfu/pi/providers"
import { MAX_IMAGE_INPUT_BYTES, harnessAcceptsImages } from "@checkfu/pi/session-protocol"
import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { DEFAULT_WORKSPACE_ID, IMAGE_MEDIA_TYPES, MAX_MESSAGE_IMAGES } from "@checkfu/sdk/Schemas"
import type { ImageMediaType, InputBlock, TextBlock, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type { FileStoreService } from "../Files/FileStore.ts"
import * as Clock from "effect/Clock"
import type * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { providersForModel, savedAddressOf } from "../Connection/WorkspaceProviders.ts"
import type { makeStoreFile } from "../Files/StoreFile.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { idempotentId, reject, reusedKey } from "./HttpHelpers.ts"
import { IMAGE_FORMAT_NAMES, imageMediaTypeOf } from "./ImageSignature.ts"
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

/** The worker encodes a scaled copy without replacing the original upload. */
export const ResizeMessageImage = Context.Reference<
	| ((
			input: Stream.Stream<Uint8Array, unknown>,
			edge: number,
			quality: number,
	  ) => Effect.Effect<Uint8Array | null>)
	| undefined
>("@checkfu/api/ResizeMessageImage", { defaultValue: () => undefined })

export interface ImageIntake {
	readonly files: FileStoreService
	readonly resize: typeof ResizeMessageImage.Service
	readonly digest: Digest.Digest["Service"]
	readonly tenants: TenantClientService
	readonly storeFile: Effect.Success<typeof makeStoreFile>
}

type PendingImage = {
	readonly media_type: ImageMediaType
	readonly size: number
} & ({ readonly file_id: string } | { readonly bytes: Uint8Array })

export const splitImages = Effect.fn("MessageImages.split")(function* (
	intake: ImageIntake,
	blocks: ReadonlyArray<InputBlock>,
	where: string,
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) {
	const text: Array<TextBlock> = []
	const pending: Array<PendingImage> = []
	const nowMs = yield* Clock.currentTimeMillis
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
			const found = imageMediaTypeOf(decoded.success)
			if (found !== source.media_type) {
				return yield* reject(
					400,
					`${where} image ${pending.length + 1} is ${found === undefined ? "not PNG, JPEG, GIF or WebP" : IMAGE_FORMAT_NAMES[found]} data sent as ${source.media_type}.`,
				)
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
			return yield* reject(404, `File ${fileId} not found.`, { resource_id: fileId })
		}
		const state = yield* intake.tenants.forTenant(workspaceId).getFile(fileId)
		if (
			state === null ||
			state.status !== "ready" ||
			state.internal ||
			state.workspace_id !== workspaceId ||
			(state.expires_at !== null && state.expires_at <= nowMs)
		) {
			return yield* reject(404, `File ${source.file_id} not found.`, {
				resource_id: source.file_id,
			})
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

const resizedCopy = Effect.fnUntraced(function* (
	intake: ImageIntake,
	image: PendingImage,
	budget: number,
) {
	if (!intake.resize || image.media_type === "image/gif") {
		return null
	}
	if ("file_id" in image) {
		const signature = yield* intake.files.read(image.file_id, {
			offset: 0,
			length: Math.min(12, image.size),
		})
		if (signature === null || imageMediaTypeOf(signature) !== image.media_type) {
			return null
		}
	}
	const edge = Math.min(2048, Math.floor(Math.sqrt(budget * 3)))
	for (const [side, quality] of [
		[edge, 85],
		[Math.floor(edge * 0.7), 85],
		[Math.floor(edge * 0.7), 60],
	] as const) {
		const input = !("file_id" in image)
			? Stream.succeed(image.bytes)
			: yield* intake.files.content(image.file_id)
		if (input === null) {
			return null
		}
		const bytes = yield* intake.resize(input, side, quality)
		if (bytes === null || imageMediaTypeOf(bytes) !== "image/jpeg") {
			return null
		}
		if (bytes.byteLength <= budget) {
			return { bytes, size: bytes.byteLength, media_type: "image/jpeg" as const }
		}
	}
	return null
})

/** Reserve text and small images first, then divide the remaining base64 space across large images. */
export const fitImages = Effect.fn("MessageImages.fit")(function* (
	intake: ImageIntake,
	where: string,
	text: string,
	pending: ReadonlyArray<PendingImage>,
) {
	const bytes = imageInputBytes(
		text,
		pending.map((image) => image.size),
	)
	if (bytes <= MAX_IMAGE_INPUT_BYTES) {
		return pending
	}
	const refused = reject(400, tooLargeMessage(where, bytes))
	if (pending.length > MAX_MESSAGE_IMAGES) {
		return yield* refused
	}
	const fitted = [...pending]
	let remaining =
		MAX_IMAGE_INPUT_BYTES -
		imageInputBytes(
			text,
			pending.map(() => 0),
		)
	let count = pending.length
	const ordered = pending
		.map((image, index) => ({ image, index }))
		.sort((a, b) => a.image.size - b.image.size)
	for (const { image, index } of ordered) {
		const budget = Math.floor(remaining / (4 * count)) * 3
		if (budget <= 0) {
			return yield* refused
		}
		if (image.size > budget) {
			const copy = yield* resizedCopy(intake, image, budget).pipe(
				Effect.catchTag("FileStoreError", () =>
					reject(503, "Image storage is unavailable. Retry the request."),
				),
			)
			if (copy === null) {
				return yield* refused
			}
			fitted[index] = copy
			remaining -= base64Length(copy.size)
		} else {
			remaining -= base64Length(image.size)
		}
		count--
	}
	return fitted
})

export const storeImages = Effect.fn("MessageImages.store")(function* (
	intake: ImageIntake,
	pending: ReadonlyArray<PendingImage>,
	scope: readonly [sessionId: SessionId, ...coordinates: ReadonlyArray<unknown>],
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) {
	const images: Array<MessageImage> = []
	for (const [index, image] of pending.entries()) {
		if ("file_id" in image) {
			images.push({ file_id: image.file_id, media_type: image.media_type })
			continue
		}
		const bytes = image.bytes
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
	workspaceId: WorkspaceId,
	canReadImages?: typeof ModelImageSupport.Service,
): Effect.fn.Return<ImageInputSupport> {
	if (!harnessAcceptsImages(harness, source) || !isAgentHarness(harness)) {
		return { supported: false, reason: "harness" }
	}
	const providers = yield* providersForModel(modelId, customProviders, workspaceId)
	const resolved = resolveModelSpecifier(modelId, { customProviders: providers })
	if (resolved === null) {
		return { supported: false, reason: "model" }
	}
	const checkModel = canReadImages ?? (yield* ModelImageSupport)
	const supported = yield* checkModel(
		resolved.provider,
		resolved.modelId,
		savedAddressOf(resolved.provider, providers, customProviders),
	)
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
	workspaceId: WorkspaceId,
	canReadImages?: typeof ModelImageSupport.Service,
) =>
	Effect.gen(function* () {
		const outcome = yield* checkImageInputSupport(
			harness,
			modelId,
			source,
			customProviders,
			workspaceId,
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
