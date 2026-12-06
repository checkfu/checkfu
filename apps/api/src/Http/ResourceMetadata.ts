import { mergeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import * as Effect from "effect/Effect"
import { reject } from "./HttpHelpers.ts"

export const applyMetadataPatch = (...args: Parameters<typeof mergeResourceMetadata>) => {
	const merged = mergeResourceMetadata(...args)
	return merged === undefined
		? reject(400, "Metadata may contain up to 16 key/value pairs.")
		: Effect.succeed(merged)
}
