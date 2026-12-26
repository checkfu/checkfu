# An automation run keeps an agent turn it already sent

A run that is interrupted right after it sent an agent step's message, or a `batch` item's, goes on with that turn. This also holds when the workspace is paused or the run's budget is spent in the meantime: the step or item ends as its turn does. Neither starts a new turn then.

When a run is cancelled or a step's `timeout` passes, only the step's own turn is stopped, also when another person's turn starts at the same moment.

Config changes: none
