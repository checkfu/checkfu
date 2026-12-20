# An incoming delivery's answer names only its run

`POST /v1/incoming/{binding_id}` answers an accepted delivery with `{"run_id": "arun_..."}`. It no longer includes a `session_id`. That id was reserved before the workflow ran, so a delivery that a gate skipped answered with a session that never existed. Read the run with `GET /v1/automation_runs/{run_id}`: its `status` tells whether it was skipped, and its `session_id` is the session it started, or null.

Config changes: none.
