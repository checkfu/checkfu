import * as Schema from "effect/Schema"

export const AuditRecordId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
).pipe(Schema.brand("AuditRecordId"))
export type AuditRecordId = typeof AuditRecordId.Type
