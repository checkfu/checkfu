# An eval run goes on starting when its caller hangs up

Once `POST /v1/eval_runs` has begun to open the cases' sessions, it goes on to store the run and send the cases when the caller closes the connection, for about 30 seconds. If no run is listed afterwards, repeat the request with the same `Idempotency-Key`.

Config changes: none
