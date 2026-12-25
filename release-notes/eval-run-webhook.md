# A webhook when an eval run finishes

Subscribe a webhook to `eval_run.completed` to learn that every case of an eval run has been graded. `data.id` is the run: read `GET /v1/eval_runs/{id}` for its summary, for example to stop a release whose pass rate fell. The event works with a webhook's `agent_ids` filter. Until now a script had to poll the run.

Config changes: none.
