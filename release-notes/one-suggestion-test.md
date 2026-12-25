# "Test changes" starts each test once

When two people press "Test changes" for the same agent and eval set at the same time, or a request to `POST /v1/agents/{agent_id}/instruction_suggestions/test` is repeated while the first one runs, both get the same eval runs. Each case runs, and is paid for, once.

To run a test again on purpose, start it with `POST /v1/eval_runs`: that always makes a new eval run, unless the request repeats an `Idempotency-Key`.

Config changes: none
