import * as Schema from "effect/Schema"

const GrowingSchema = Schema.Struct({
	allOf: Schema.Tuple([Schema.Struct({ enum: Schema.Array(Schema.String) })]),
})

/** The values a response field that may gain more has today. */
export const knownValues = (field: Schema.Top) =>
	Schema.decodeUnknownSync(GrowingSchema)(Schema.toJsonSchemaDocument(field).schema).allOf[0].enum
