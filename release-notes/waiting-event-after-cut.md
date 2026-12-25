# A run that waits sends its event after an interruption

When a run is interrupted, or its `automation_run.waiting` event cannot be stored, right after a wait opens, the run tries again after 30 seconds while it still waits, with the same event ID. Lists then show it as `waiting`.

Config changes: none
