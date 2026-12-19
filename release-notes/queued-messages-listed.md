# The messages waiting behind a turn can be listed and cancelled, and 32 may wait

`GET /v1/sessions/{id}/inputs` lists the messages waiting behind a session's running turn, oldest first, with each message's event ID, content, when it was queued and the turn it joins. Session tokens with `events:read` may list them. `DELETE /v1/sessions/{id}/inputs/{input_id}`, with a key, takes one back: it never joins a turn and its `user.message` event is removed; it answers `404` once the message joined a turn. Up to 32 messages may wait instead of 8. One more is refused with `429` and the new code `session_queue_full`, whose message says how many are waiting.

Config changes: none
