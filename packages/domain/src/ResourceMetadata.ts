import { NonNegativeInt, ResourceMetadata } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const EMPTY_RESOURCE_METADATA = "{}"

export const StoredResourceMetadata = Schema.String.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(EMPTY_RESOURCE_METADATA)),
	Schema.withConstructorDefault(Effect.succeed(EMPTY_RESOURCE_METADATA)),
)

export const ResourceConfigurationVersion = NonNegativeInt.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(0)),
	Schema.withConstructorDefault(Effect.succeed(0)),
)

const decodeMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(ResourceMetadata))

const EMPTY_METADATA: ResourceMetadata = {}

export const resourceMetadataFields = (text: string | undefined) => ({
	metadata:
		text === undefined || text === EMPTY_RESOURCE_METADATA ? EMPTY_METADATA : decodeMetadata(text),
})

export const encodeResourceMetadata = (metadata: ResourceMetadata): string =>
	JSON.stringify(
		Object.fromEntries(
			Object.keys(metadata)
				.sort()
				.map((key) => [key, metadata[key]]),
		),
	)
