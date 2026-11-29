import { encodeResourceMetadata, resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import { ResourceMetadata } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { reject } from "./HttpHelpers.ts"

const isResourceMetadata = Schema.is(ResourceMetadata)

export const applyMetadataPatch = (
	text: string | undefined,
	patch: Readonly<Record<string, string | null>> | null,
	options: { readonly deleteEmpty?: true } = {},
) => {
	const existing = resourceMetadataFields(text).metadata ?? {}
	const updated = new Map(Object.entries(patch === null ? {} : existing))
	for (const [key, value] of Object.entries(patch ?? {})) {
		if (value === null || (value === "" && options.deleteEmpty === true)) {
			updated.delete(key)
		} else {
			updated.set(key, value)
		}
	}
	const metadata = Object.fromEntries(updated)
	return isResourceMetadata(metadata)
		? Effect.succeed(encodeResourceMetadata(metadata))
		: reject(400, "Metadata may contain up to 16 key/value pairs.")
}
