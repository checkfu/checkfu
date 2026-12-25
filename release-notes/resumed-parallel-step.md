# A resumed run goes on at the failed step of a parallel branch

- Resuming a run whose `parallel` step failed goes on at the failed step of the failed branch, also when other steps came before the `parallel` step, when the failed step is in a `parallel` step within a branch, and when a loop had reached the `parallel` step before. The finished steps are not run again, and the branches that completed keep their results, child automations included. This also holds when the resumed run is interrupted before its branches have started.
- Such a run can be resumed when all its other branches have finished and their results are kept. When the run's deadline stopped a branch, or when a child automation finished and the results of the branches were together too large to keep, no resume is offered.
- A resumed run that fails again can be resumed in the same way. It keeps the steps, results and stored outputs of all the runs before it.
- Cancelling a run that was interrupted while it started its branches cancels those branches too.
- An `each` step that reads `sessions` and is interrupted reads the same sessions again from its first item. A `sessions` read that fails after an interruption leaves the unread sessions for the next run.

Config changes: none
