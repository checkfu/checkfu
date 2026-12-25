# Send a compact request again without paying twice

`POST /v1/sessions/{session_id}/compact` takes an optional `Idempotency-Key`. When the answer is lost, send the request again with the same key: it gets the first result, and no second summary is written. A repeat that arrives while the first request runs waits for it. The key is kept for 24 hours within the session. The same key with other instructions is refused with 409 and `idempotency_key_reused`.

A request without a key works as before.

Config changes: none
