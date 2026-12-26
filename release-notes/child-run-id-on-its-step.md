# A step that runs another Automation names the run it started

In the steps of an Automation run, a `run` step has `child_run_id`: the ID of the run it started in the other Automation, also when that run failed, was cancelled or reached the step's timeout. Read that run at `GET /v1/automation_runs/{automation_run_id}`. The field is left out when no run was started, and on steps recorded before this release.

Config changes: none
