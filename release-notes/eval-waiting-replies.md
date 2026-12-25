# Eval runs show a reply before it is graded

- A case whose run has stopped now shows its reply `text`, `latency_ms` and `usage` while a grader still has to answer, for example because a budget is spent. `passed` stays null and `grades` stays empty until every grader has answered. The run's `input_tokens` and `output_tokens` count these replies too.

Config changes: none.
