import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import { NonNegativeInt } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const StoredTimestamp = NonNegativeInt.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(0)),
	Schema.withConstructorDefault(Effect.succeed(0)),
)

const StoredArchivedTimestamp = Schema.NullOr(NonNegativeInt).pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(null)),
	Schema.withConstructorDefault(Effect.succeed(null)),
)

export const resourceTimestampFields = {
	created_at: StoredTimestamp,
	updated_at: StoredTimestamp,
	archived_at: StoredArchivedTimestamp,
}

export const EMPTY_RESOURCE_TIMESTAMPS = {
	created_at: 0,
	updated_at: 0,
	archived_at: null,
}

export const millisOf = (envelope: { readonly at: DateTime.Utc }) =>
	DateTime.toEpochMillis(envelope.at)
