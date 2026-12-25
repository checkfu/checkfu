# The audit log records each provider credential change once

A change of a provider credential has one record in the audit log, however often its request is sent. A request that was cut before its record was written writes it when you send the request again. An update that repeats what is stored, including the same key, adds no record and leaves `updated_at` as it is.

Config changes: none.
