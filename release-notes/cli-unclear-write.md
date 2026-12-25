# The CLI warns after a 503 or 408 on a write

A write that met a bare `503` or `408` now ends with "It may have been done: look before you repeat it.", as after a `502`. When the command was given its own `--idempotency-key`, it says to try again with the same key.

Config changes: none
