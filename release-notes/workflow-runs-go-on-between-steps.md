# Continue a workflow run that was interrupted between two steps

A workflow run that was interrupted after it recorded a step and before it began the next one stopped there, and failed some minutes later. So did a run interrupted after its last step, though all its work was done. The run now continues with the next step, or finishes with its result.

A `for each` step that was interrupted between two child runs failed the run. It now keeps the results it has and continues with the child run it had started. An agent step whose session has gone on to later turns now gets the reply of its own turn after an interruption.

After a rollback, the older release does not continue a run that was interrupted right after a wait or a child run ended. That run fails some minutes later.

Config changes: none
