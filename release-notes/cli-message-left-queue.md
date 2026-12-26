# The CLI says when a message left the queue without a run

- `checkfu sessions wait` exits `1` and says so when the session's last message was taken back before its run started. When a turn ended after that, it prints the last run as before.
- `checkfu run` exits `1` and says that its message was taken back or dropped from the queue, when that happens while it waits.

Config changes: none
