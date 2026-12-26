# A repeated cancel of an Automation run gets the same answer

`POST /v1/automation_runs/{automation_run_id}/cancel` on a run that is already cancelled answers 200 with `resolution: "cancelled"`, whoever cancelled it. You can send a cancel again when its answer was lost.

Breaking: it answered 409 before. A run that succeeded or failed still answers 409, and so does a cancel that names a `node` when that step no longer waits.

Config changes: none.
