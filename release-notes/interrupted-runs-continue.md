# An automation run that is interrupted goes on where it stopped

A run can be interrupted, for example by a deploy. It now goes on from what it had done:

- Between two steps, it continues with the next step. After its last step, it finishes with its result. Before, such a run failed some minutes later.
- An agent step or a `batch` item goes on with the turn it already sent, and gets the reply of that turn also when its session has gone on to later turns. This also holds when the workspace is paused or the run's budget is spent in the meantime.
- An agent step with criteria keeps its count of attempts, so an interruption does not add to `max_attempts`.
- A step that starts a child automation finds the child it started and waits for it. A `for each` step keeps the results it has and goes on with the child run it had started.
- A `parallel` step starts each branch once, with the results of the steps before it.
- A run that was taking the result of a child, a list of children or parallel branches takes it again. Before, it could end as failed although the other runs had succeeded.
- A decision, a guard or a check of a reply that was answered is not asked or counted again. One whose answer never arrived is asked again.
- A script step's change to the automation state is applied once. A script interrupted before it answers runs again.
- A `sessions` step reads again from where it began, so no session is left out.
- A run that opened a wait sends its `automation_run.waiting` event, after about 30 seconds if the first try failed, with the same event ID.

When a run is cancelled or a step's `timeout` passes, only the step's own turn is stopped, also when another person's turn starts at the same moment.

After a rollback, the older release does not continue a run that was interrupted right after a wait or a child run ended. That run fails some minutes later.

Config changes: none
