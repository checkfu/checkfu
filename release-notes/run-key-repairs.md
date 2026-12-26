# A reused run key is compared with the whole request

`POST /v1/sessions/{session_id}/runs` answers 409 with `idempotency_key_reused` when a request repeats an `Idempotency-Key` with another `verify` or `model_spend_limit_micro_usd`. It answered with the first run before, without the changed check or limit.

When two `POST /v1/runs` with one key run at the same time and the second finishes first, both get the same answer.

Breaking: `POST /v1/sessions/{session_id}/runs` sent again with a used `Idempotency-Key` that changes only `verify` or `model_spend_limit_micro_usd` answers 409 where it answered 200. Send it with a new key.

Config changes: none.
