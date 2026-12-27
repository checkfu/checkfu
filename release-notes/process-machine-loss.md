# Report when a background process loses its machine

After a workspace restart, Checkfu checks which machine ran a background command before reading or stopping it. If that machine disappeared, the session hears about the loss. If the runner is temporarily unreachable, Checkfu waits for it to reconnect.

Config changes: none.
