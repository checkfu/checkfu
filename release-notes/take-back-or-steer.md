# Take back a waiting message or send it now

When two requests try to take back a message and send it to the running turn at the same time, only one succeeds. If the turn has accepted the message, taking it back returns 404. If you take it back first, the turn never reads it.

Config changes: none.
