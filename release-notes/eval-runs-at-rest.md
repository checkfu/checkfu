# Eval runs wait while their workspace is paused or archived

An eval run in a paused or an archived workspace sends no case and asks no grader. Reading, listing or comparing runs, and reading instruction suggestions with an eval set, shows the run as `running`: a case whose message is still to be sent has `run_status` `queued`, and a case that has answered shows its reply without grades.

After a pause a run whose cases have answered is graded without being read, usually within an hour, and completes if its graders can answer then. Otherwise it completes when it is read again with `sessions:write`. A run with a case that was never sent, and a run in a workspace that was archived for longer than an hour, also continues when it is read with `sessions:write`.

A case that was already waiting for a running slot when the pause began is still dropped after an hour and counts as failed.

Config changes: none.
