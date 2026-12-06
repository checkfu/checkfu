import * as Schema from "effect/Schema"

export const MAX_ERASURE_JOB_ID_LENGTH = 128

export const ErasureJobId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_ERASURE_JOB_ID_LENGTH),
).pipe(Schema.brand("ErasureJobId"))
export type ErasureJobId = typeof ErasureJobId.Type
