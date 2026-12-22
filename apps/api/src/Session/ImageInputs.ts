import { refuseInput } from "../ResourceInputError.ts"
import { resolveModelSpecifier } from "@checkfu/pi/providers"
import { MAX_IMAGE_INPUT_BYTES, harnessAcceptsImages } from "@checkfu/pi/session-protocol"
import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { providersForModel, savedAddressOf } from "../Connection/WorkspaceProviders.ts"
import type { ProviderSpec } from "@checkfu/pi/providers"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { ModelImageSupport } from "./ModelImageSupport.ts"

const utf8 = new TextEncoder()
const IMAGE_OVERHEAD_BYTES = 64

/** Number of ASCII characters in a padded base64 encoding. */
export const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3)

/** At least the JSON size the harness measures for this text with these images. */
export const imageInputBytes = (text: string, imageBytes: ReadonlyArray<number>): number =>
	utf8.encode(JSON.stringify(text)).byteLength +
	IMAGE_OVERHEAD_BYTES +
	imageBytes.reduce((sum, size) => sum + base64Length(size) + IMAGE_OVERHEAD_BYTES, 0)

/** Explains the combined text and image limit for one submitted message. */
export const tooLargeMessage = (where: string, bytes: number) =>
	`${where} takes ${bytes} bytes as JSON with its images in base64; at most ${MAX_IMAGE_INPUT_BYTES} fit. Send fewer or smaller images.`

/** The text one turn reads from the messages it takes, as the harness call joins it. */
export const turnText = (messages: ReadonlyArray<string>): string =>
	messages.filter((text) => text !== "").join("\n")

/** Returns the size refusal for the next turn, including already queued messages. */
export const queuedImagesTooLarge = (
	messages: ReadonlyArray<string>,
	imageBytes: ReadonlyArray<number>,
): string | undefined => {
	const bytes = imageInputBytes(turnText(messages), imageBytes)
	return bytes <= MAX_IMAGE_INPUT_BYTES
		? undefined
		: `The next turn reads the queued messages together with this one: ${bytes} bytes as JSON with their images in base64, and at most ${MAX_IMAGE_INPUT_BYTES} fit. Wait for the running turn to finish, or send fewer or smaller images.`
}

/** Origin used to check the harness image policy. */
export type ImageInputSource = Parameters<typeof harnessAcceptsImages>[1]

/** Unknown support means a provider lookup could not finish. */
export type ImageInputSupport =
	| { readonly supported: true }
	| { readonly supported: false; readonly reason: "harness" | "model" }
	| { readonly supported: null }

/** Checks the selected harness and workspace model before accepting images. */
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

/** Rejects unsupported input and distinguishes an unavailable capability lookup. */
export const validateImageInput = (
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
			return yield* refuseInput(
				"unavailable",
				"Image capability could not be checked. Retry the request.",
			)
		}
		if (outcome.reason === "harness") {
			const input = source === "user_message" ? "user messages" : "custom tool results"
			return yield* refuseInput(
				"invalid",
				`The ${harness} harness does not accept images in ${input}. Send text or choose a harness that supports image input there.`,
			)
		}
		return yield* refuseInput(
			"invalid",
			`The model "${modelId}" does not accept images. Choose a model with image input or send text only.`,
		)
	})
