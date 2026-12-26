# Grading an eval run needs `sessions:write`

Grading a run needs `sessions:write`; its stored results can be read with `sessions:read`. This holds for `GET /v1/eval_runs/{eval_run_id}`, its `/compare`, `GET /v1/eval_sets/{eval_set_id}/runs` and `GET /v1/agents/{agent_id}/instruction_suggestions` with `eval_set_id`, also through the SDKs, the CLI and the MCP tools.

A run still grades itself when its last case settles, and tries again for up to an hour when a grader cannot answer, whoever reads it.

Breaking: a key or workspace member without `sessions:write` that reads a run which is not complete sees it as stored: `status` is `running`, a case that has answered shows its reply without a grade until it is graded, and a case whose message is still to be sent has `run_status` `queued`. Such a read sends no case and asks no grader. A run that did not finish by itself continues when somebody with `sessions:write` reads it. If an app waits for eval runs with a key that has only `sessions:read`, give that key `sessions:write`, or subscribe to the `eval_run.completed` webhook.

Config changes: none.
