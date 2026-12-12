import * as Schema from "effect/Schema"

export const AuditRecordId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
).pipe(Schema.brand("AuditRecordId"))
export type AuditRecordId = typeof AuditRecordId.Type

export const AuditAction = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
export const AuditResourceId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
export const AuditHash = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
export const OptionalAuditField = Schema.String.check(Schema.isMaxLength(128))
