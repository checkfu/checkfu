import * as Schema from "effect/Schema"

export const CredentialId = Schema.String.check(Schema.isMinLength(1)).pipe(
	Schema.brand("CredentialId"),
)
export type CredentialId = typeof CredentialId.Type
