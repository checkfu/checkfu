# Suggested eval cases, and eval runs that try new instructions

`GET /v1/agents/{agent_id}/eval_suggestions` suggests up to ten eval cases from the agent's runs of the last seven days. It uses fixed rules and no model: the message of each failed run, and the newest message of each common shape among completed runs, with that run's reply as the expected one. The answer holds `set`, ready to send to `POST /v1/eval_sets`, and `sources`, which says which run each case came from. The CLI command is `agents suggest-eval-cases`, and the MCP tool is `agents_suggestEvalCases`.

`POST /v1/eval_runs` takes an optional `system`. Each case then runs with those instructions in place of the agent version's, so an instruction change can be tried against a set before it is saved as a version. The run and both sides of a comparison report `system`, which is null for a run with the version's own instructions.

Config changes: none. Tenant storage gains a `system_override` column on eval runs (migration 45).
