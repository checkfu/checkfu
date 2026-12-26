# A rubric whose answer cannot be used ends its case

When the decision model answers a `rubric` grader with something that cannot be used, because it does not fit the question or is too large, the grader fails with that reason after one question. The run completes and sends `eval_run.completed`. The same question was asked again until now, for an hour and then on every read of the run, and each one was billed.

One odd answer therefore fails its case. Start a new run to ask again. A decision model that is busy or cannot be reached is still asked again, as before.

A run that waits on such an answer when you upgrade ends by the same rule the next time it asks.

Config changes: none
