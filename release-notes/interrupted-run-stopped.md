# A run the person interrupted is stopped, not completed

A turn interrupted with `user.interrupt` while a tool ran ended as if the agent had finished: its run said `completed`. The run list said the same for a turn interrupted during a model request. Both runs are now `stopped`, as the run statuses are documented. The `session.status_idle` event still reports `end_turn` for an applied interrupt, as documented.

Config changes: none
