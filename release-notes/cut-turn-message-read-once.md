# A message handed to an interrupted turn is read once

When a session restarts while a turn is being interrupted, a message that had been handed to that turn is read once, in the next turn, and starts no model call of its own.

Config changes: none.
