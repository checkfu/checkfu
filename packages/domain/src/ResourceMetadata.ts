import { MAX_METADATA_PAIRS, SessionMetadata } from "@checkfu/sdk/Schemas"
import type { ResourceMetadata } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const EMPTY_RESOURCE_METADATA = "{}"

export const StoredResourceMetadata = Schema.String.pipe(
	Schema.withConstructorDefault(Effect.succeed(EMPTY_RESOURCE_METADATA)),
)

const decodeMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(SessionMetadata))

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

export const mergeResourceMetadata = (
	text: string | undefined,
	patch: Readonly<Record<string, string | null>> | null,
	options: { readonly deleteEmpty?: true } = {},
) => {
	const existing = resourceMetadataFields(text).metadata
	const updated = new Map(Object.entries(patch === null ? {} : existing))
	for (const [key, value] of Object.entries(patch ?? {})) {
		if (value === null || (value === "" && options.deleteEmpty === true)) {
			updated.delete(key)
		} else {
			updated.set(key, value)
		}
	}
	const metadata = Object.fromEntries(updated)
	// A fork of a session with 16 pairs holds more, and stays editable.
	return updated.size <= Math.max(MAX_METADATA_PAIRS, Object.keys(existing).length)
		? encodeResourceMetadata(metadata)
		: undefined
}
