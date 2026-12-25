# Retry a run without a session safely

`POST /v1/runs` takes an `Idempotency-Key`. A repeat with the same key and body gets the answer of the first request and starts no second paid run. A repeat sent while the run is still going waits for it. If the first request died before it answered, the repeat takes up its run. A different body with the same key answers 409 with `idempotency_key_reused`.

For this, a keyed `POST /v1/runs` keeps the answer, with the run's reply and its parsed output, in your workspace for about 24 hours. It is then deleted, and deleting the workspace deletes it at once. An answer above 128 KiB is not kept: a repeat answers 409 and says so, and the run is not started again. Without a key nothing is kept.

The TypeScript client sends a key of its own with every write, so its retries are covered and its answers are kept. Create the client with `autoIdempotencyKey: false` to keep nothing.

A run that is still going at its `timeout_ms` now answers `status: stopped` with an `error` of type `timeout`. It answered `status: running` before, although it was stopped then too. If the request dies, the run is stopped a minute after its `timeout_ms`.

Config changes: none.
