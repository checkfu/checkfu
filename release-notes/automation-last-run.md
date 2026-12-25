# See how an Automation's last run ended

An Automation now carries `last_run`: the newest run that has ended, with its ID, its number, its time and whether it succeeded, failed or was cancelled. A run whose last step is an agent counts as failed when the agent's turn fails, although the run itself keeps the status `started`. Skipped firings do not count.

The field is left out until a run has ended, so an Automation from before this release shows it after its next run.

The description of webhook events now says that such a run sends `automation_run.succeeded` once its session has started.

Config changes: none
