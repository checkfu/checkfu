# A queued run's receipt names a session only when the run opens one

`POST /v1/automations/{id}/run`, `run_with_input`, rerun and recover answered a `session_id` for every run, but a workflow's agent steps open their own sessions, so for most workflows that id never existed. The receipt's `session_id` is now `null` unless the automation has an agent node with no exits (which hands the run to that session), and it matches the run's own `session_id`, which was already nullable. A client built against an earlier SDK that reads the receipt's `session_id` as a string needs that SDK's next release to read a workflow's receipt.

Config changes: none
