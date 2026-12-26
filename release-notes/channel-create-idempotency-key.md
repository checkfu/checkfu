# Create a channel safely more than once

`POST /v1/inbound_channels` takes an optional `Idempotency-Key`. Repeating a create with the same key and body answers the channel the first one made, as it is now, and asks and tells the vendor nothing again. The same key with another body, or another secret, answers `409 idempotency_key_reused`. A refused create leaves the key free. Without the header nothing changes.

Config changes: none
