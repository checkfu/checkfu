# Python rejects unsupported idempotency keys

Passing `idempotency_key` to an operation without idempotency support now raises `TypeError` before sending the request.

Breaking: in the Python client, a call that passes `idempotency_key` to an operation that takes none now raises `TypeError`, where it sent the request before. Remove the argument there, and do not retry those writes automatically.

Config changes: none.
