# A spend stop names the limit that caused it

When a spend limit ends a turn, `budget_stop` now has `limit`: `workspace`, `automation_run`, `run`, `session` or `parent_session`. It is on the `session.status_idle` event, on a session run and in the answer to a message to an agent. A turn that ends before its first model request, because the Session is already at its limit, has `budget_stop` too. When a limit could not be read, the turn ends with `budget_unavailable` and no `budget_stop`.

The error of an Automation step names the limit as well, with the step that lets the workflow go on. For a run's own budget that is: raise `run_budget_micro_usd` on the Automation whose run is spent, then rerun, because a run keeps the limit it started with. For a budget of the workspace it says that a workspace admin can raise or pause it. A run that ends with `budget_exceeded` says how to go on in the same way.

No error type and no value of `reason` changes.

Config changes: none.
