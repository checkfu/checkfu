# A keyed session create returns the session as it is

`POST /v1/sessions` with a `key` returns the session that holds the key as it is now, also when the request carries an `Idempotency-Key`. The TypeScript client sends that header by itself. The answer had zero usage and turn 0 or 1 before, whatever the session had done since, and the same `Idempotency-Key` with another body answered 409.

A repeated keyed create also stores a repository's `authorization_token` that the first create could not store, as long as the session has had no turn.

Config changes: none.
