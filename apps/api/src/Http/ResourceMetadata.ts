import { mergeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import { MAX_METADATA_PAIRS } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { reject } from "./HttpHelpers.ts"

export const tooMuchMetadata = reject(
	400,
	`Metadata may contain up to ${MAX_METADATA_PAIRS} key/value pairs.`,
)

export const applyMetadataPatch = (...args: Parameters<typeof mergeResourceMetadata>) => {
	const merged = mergeResourceMetadata(...args)
	return merged === undefined ? tooMuchMetadata : Effect.succeed(merged)
}
