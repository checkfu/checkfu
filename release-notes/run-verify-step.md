# A run can check the agent's work with a command

`POST /v1/sessions/:session_id/runs` takes `verify: {command, timeout_seconds?, cwd?, env?}`. After the agent's final reply and before the run completes, the command runs in the session's machine, in the workspace the agent left. The run then carries `verification: {status, exit_code, duration_ms, output_excerpt}`, where status is `passed`, `failed`, `timed_out` or `error`. A failing check never changes how the run ended. Runs without a verify step answer `verification: null`.

Config changes: none
