import { CredentialAuth, MAX_CREDENTIAL_SECRET_LENGTH } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

const CatalogId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,79}$/u))
export const CatalogCredentialRequest = Schema.Struct({
	service: CatalogId,
	credential: CatalogId,
	token: Schema.String.check(Schema.isMaxLength(MAX_CREDENTIAL_SECRET_LENGTH)),
	settings: Schema.optionalKey(
		Schema.Record(CatalogId, Schema.String.check(Schema.isMaxLength(512))),
	),
})

export const CatalogCredentialPreview = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		auth: CredentialAuth,
		account: Schema.NullOr(Schema.String),
	}),
	Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
])
