# A cancelled message keeps its run ID to itself

When a message that waits is cancelled, the turn number its run ID names is not given to a later message. A caller that still holds the ID reads `404` for it, never another message's run. Before a session's first run nothing is skipped: the run that starts it is always number 1.

Config changes: none.
