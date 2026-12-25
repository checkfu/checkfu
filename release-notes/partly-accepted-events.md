# A partly accepted events request says what was accepted

When `POST /v1/sessions/{session_id}/events` saves some events and then refuses a later one, the answer is the refusal, with the receipts of the saved events in `accepted` and the position of the refused one in `failed_index`. This now also holds when a saved event is a tool result, a tool confirmation, a system message or a scheduled message, whose receipts hold a time. The same is true of `unconfirmed_index`, when it is not certain that the last event was saved.

A receipt in `accepted` has the same form as in `data`. Sending the same events again with the same IDs or `Idempotency-Key` saves none of them twice.

Config changes: none.
