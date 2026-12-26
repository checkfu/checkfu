# Send a compact request again without paying twice

`POST /v1/sessions/{session_id}/compact` takes an optional `Idempotency-Key`. When the answer is lost, send the request again with the same key: it gets the first result, and no second summary is written. A repeat that arrives while the first request runs waits for it. After a 503, or when the server stopped during the summary, a repeat can write and charge another one. The key is kept for 24 hours within the session. The same key with other instructions is refused with 409 and `idempotency_key_reused`.

A request without a key works as before. The TypeScript client always sends a key, so its `compact` gets "try again" from a session object that still runs the previous release, until that object is updated.

`changed` is now `false` when the context was reset while the summary was being written, because that summary is dropped.

Config changes: none
