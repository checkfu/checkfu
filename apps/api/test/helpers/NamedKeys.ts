import * as Schema from "effect/Schema"
const ApiKeyJson = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("api_key"),
	name: Schema.String,
	hint: Schema.String,
	status: Schema.Literals(["active", "archived"]),
	created_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
	last_used_at: Schema.NullOr(Schema.String),
	expires_at: Schema.NullOr(Schema.String),
	scopes: Schema.NullOr(Schema.Array(Schema.String)),
	secret: Schema.optionalKey(Schema.String),
})

const ErrorJson = Schema.Struct({
	error: Schema.Struct({
		type: Schema.String,
		message: Schema.String,
		code: Schema.optionalKey(Schema.String),
	}),
})

export const decodeKey = Schema.decodeUnknownSync(ApiKeyJson)
export const decodeError = Schema.decodeUnknownSync(ErrorJson)

export const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` })

const ListApiKeysJson = Schema.Struct({
	data: Schema.Array(ApiKeyJson),
	next_page: Schema.NullOr(Schema.String),
})

export const decodeList = Schema.decodeUnknownSync(ListApiKeysJson)
