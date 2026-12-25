# A resumed run goes on at the failed step of a parallel branch

- Resuming a run whose `parallel` step failed goes on at the failed step of the failed branch, also when other steps came before the `parallel` step. The branches that completed keep their results, also when the resumed run is interrupted before its branches have started.
- Cancelling a run that was interrupted while it started its branches cancels those branches too.
- An `each` step that reads `sessions` and is interrupted reads the same sessions again from its first item. A `sessions` read that fails after an interruption leaves the unread sessions for the next run.

Config changes: none
