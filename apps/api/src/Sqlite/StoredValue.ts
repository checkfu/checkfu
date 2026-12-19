import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

/**
 * A stored value this release cannot read, such as a union member a newer release wrote. Reading
 * it dies with this instead of answering a default, so a default is never written back over it.
 */
export class StoredValueUnreadable extends Schema.TaggedError<
	StoredValueUnreadable,
	{ readonly brand: unique symbol }
>()("StoredValueUnreadable", { column: Schema.String, issue: Schema.String }) {}

/** Whether a failure is a stored value this release cannot read. */
export const isStoredValueUnreadable = Schema.is(StoredValueUnreadable)

/** A decoder for a stored value that throws StoredValueUnreadable, naming its column, when it does not decode. */
export const decodeStoredOrThrow = <S extends Schema.ConstraintDecoder<unknown>>(
	schema: S,
	column: string,
) => {
	const decode = Schema.decodeUnknownResult(schema)
	return (raw: unknown): S["Type"] => {
		const decoded = decode(raw)
		if (Result.isFailure(decoded)) {
			throw new StoredValueUnreadable({ column, issue: decoded.failure.message })
		}
		return decoded.success
	}
}
