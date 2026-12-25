# The audit log records each provider credential change once

A change of a provider credential has one record in the audit log, however often the same request is sent. A request that was cut before its record was written writes it when you send the request again. An update that changes nothing leaves `updated_at` as it is, also when it sends the stored key again.

Config changes: none.
