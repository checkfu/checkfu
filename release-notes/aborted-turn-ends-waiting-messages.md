# The agent reads a handed-over message once after an interrupted turn

When a turn is interrupted, a message handed to it waits for a later turn. Pi's own copy of that message now always ends before the later turn starts, also when the Session restarts during the interrupt. The agent reads the message once, and no extra model call runs for it.

Config changes: none.
