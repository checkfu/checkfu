# Python rejects unsupported idempotency keys

Passing `idempotency_key` to an operation without idempotency support now raises `TypeError` before sending the request.

Breaking: such a call sent the request before. Remove the argument from unsupported operations and avoid retrying those writes automatically.

Config changes: none.
