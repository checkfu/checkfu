# Each model call's cost is recorded where it belongs

- When a session is deleted, every model call still open is recorded in the workspace's usage, however long it has been open. A price that arrives within 15 minutes is recorded; after that the call is recorded without a price, and counts as any unpriced call does. A spend budget with `action: block` that covers the session then refuses further model calls with `budget_unavailable` until you raise its limit, pause or archive it, or its period ends.
- When a call of an automation run's session gets its cost after the run ended, the run's budget report adds that call's cost and leaves out a later compact.

Config changes: none
