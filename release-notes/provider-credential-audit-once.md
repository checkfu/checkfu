# The audit log records each provider credential change once

A repeated request that changes nothing adds no record to the audit log: a create sent again with the same `Idempotency-Key`, an update that names what is already stored, and a delete of a deleted credential. An update that sends a key is always recorded.

Config changes: none.
