# A run that starts to wait always sends its event

`automation_run.waiting` was lost when the run was interrupted, or the event could not be stored, right after the wait opened. Nobody was then told that an approval was due, and the run could stay `running` in lists until it was answered or timed out. The run now tries again after 30 seconds while it still waits, with the same event ID.

Config changes: none
