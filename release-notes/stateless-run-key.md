# Retry a run without a session safely

`POST /v1/runs` takes an `Idempotency-Key`. A repeat with the same key and body within 24 hours gets the answer of the first request and starts no second paid run. A repeat sent while the run is still going waits for it. If the first request died before it answered, the repeat takes up its run. A different body with the same key answers 409 with `idempotency_key_reused`. The answer, with its reply and output, is kept for 24 hours for this; without a key nothing is kept.

The TypeScript client sends a key of its own with every write, so its retries are covered and its answers are kept. Create the client with `autoIdempotencyKey: false` to keep nothing.

Config changes: none.
