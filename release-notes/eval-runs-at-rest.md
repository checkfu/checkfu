# Eval runs wait while their workspace is paused or archived

An eval run in a paused or an archived workspace sends no case, asks no grader and stores no result. Reading, listing or comparing runs, and reading instruction suggestions with an eval set, shows the run as `running`: a case whose message is still to be sent has `run_status` `queued`, and a case that has answered shows its reply without grades.

After a pause the run is graded and completes by itself, usually within an hour. A run whose case was never sent, and a run in a workspace that was archived for longer than an hour, continues the next time it is read.

Config changes: none.
