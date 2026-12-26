# An eval run that cannot be graded does not start

`POST /v1/eval_runs` and `POST /v1/agents/{agent_id}/instruction_suggestions/test` are refused before any case starts when a grader has nothing to answer it. No session is opened and no model is called.

Breaking: a set with a `rubric` grader answers 400 with code `decision_model_unavailable` when the deployment has no decision model key and the grader names no usable `provider_credential_id`. A set with a `code` grader answers 503 when the deployment has no script sandbox. Both started a run before, and every case counted as failed. Set `TYPESAFE_API_KEY` on the deployment, or name a saved credential in the grader.

Config changes: none.
