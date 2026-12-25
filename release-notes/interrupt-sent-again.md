# An interrupt sent again after a cut stops its own turn

A `user.interrupt` is confirmed once its stop is stored. When a request is cut and you send it again with the same event ID or `Idempotency-Key`, it stops the turn it was first sent for. If that turn is over, a later turn goes on. After a restart, a turn whose interrupt was confirmed is stopped when the session wakes.

Config changes: none.
