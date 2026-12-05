import * as Schema from "effect/Schema"

export const VaultId = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("VaultId"))
export type VaultId = typeof VaultId.Type
