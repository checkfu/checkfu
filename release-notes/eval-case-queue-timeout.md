# An eval run completes when a case never gets a running slot

A case of an eval run that waits an hour for a running slot now ends there. It gets one failed grade of type `run` with the reason, and `run_status` is null. When the other cases have ended too, the run completes and sends `eval_run.completed`, without anyone reading it. `completed_at` is then the time the last case ended.

Such a case counts as failed in `summary`, as a case that could not start does.

Config changes: none.
