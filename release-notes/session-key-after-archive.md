# A session key gets a new session once its session is archived or deleted

A create with a `key` whose session was archived or deleted used to answer 201 with the terminated session and drop `initial_events`; after `DELETE`, the next session reused the deleted session's ID. Now the key's next create makes a new session with a new ID and delivers its `initial_events`, `GET /v1/sessions?key=` finds the live one (or with `include_archived=true` the newest archived one), and a session ID is never used again: a deleted session leaves a tombstone, and an `Idempotency-Key` create retried after its session was deleted answers `409`.

Sessions deleted before this release left no tombstone, so their IDs can still be taken once by a keyed create.

Config changes: none
