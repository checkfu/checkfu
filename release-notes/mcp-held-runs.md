# MCP waits for a held run, keeps the request ID of a failed batch call, and finds endpoints from a sentence

- `POST /v1/runs` and `POST /v1/sessions/{session_id}/runs` with `wait: true` get their `timeout_ms` on top of the 60 seconds every call has. A wait of a minute or more ended with "whether this call took effect is unknown", and a run made by `POST /v1/runs` cannot be read again.
- A call that fails inside a batch answers with the API's whole error, `request_id` included, beside `results`, `failed_call` and `not_run`.
- When a call gets no usable reply, the advice follows the operation: a delete, an archive or another call the API treats the same when repeated says "Retrying is safe." instead of asking to read the resource first.
- `search` ignores the punctuation around a query's words, so "How do I create a webhook?" finds `webhooks_createWebhook`.

Config changes: none
