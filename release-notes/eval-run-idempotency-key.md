# Start an eval run safely a second time

- `POST /v1/eval_runs` takes an `Idempotency-Key`. Sending the same request again with the same key within 24 hours returns the run the first one started. A client that lost the answer had no way to send it again without starting, and paying for, a second run.
- The CLI takes it as `checkfu eval-runs create --idempotency-key`.
- Two requests with the same key at the same moment start one run. The one that comes second can leave an empty session per case in the session list, which you can delete.
- Upgrade the server before the clients. The TypeScript and Python clients send a key by themselves and repeat a request whose answer was lost; an older server does not read the key on this route and starts a second run.

Config changes: none.
