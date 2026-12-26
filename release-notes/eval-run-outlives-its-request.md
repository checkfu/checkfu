# An eval run starts also when its caller hangs up

Once `POST /v1/eval_runs` has begun to open the cases' sessions, it stores the run and sends every case also when the caller closes the connection. Repeat the request with the same `Idempotency-Key`, or list the set's runs, to find the run.

Config changes: none
