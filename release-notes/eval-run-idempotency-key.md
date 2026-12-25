# Start an eval run safely a second time

- `POST /v1/eval_runs` takes an `Idempotency-Key`. Sending the same request again with the same key within 24 hours returns the run the first one started. A client that lost the answer had no way to send it again without starting, and paying for, a second run.
- The CLI takes it as `checkfu eval-runs create --idempotency-key`.

Config changes: none.
