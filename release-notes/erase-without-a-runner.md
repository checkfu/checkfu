# Deleting a session no longer waits for a runner that cannot return

Deleting or archiving a session erases the files and repository tokens its workspace holds before it removes the session's machine, so they are gone also while a self-hosted runner is offline. The machine itself, and for a deletion the rest of the session, still wait for that runner.

When the session's environment was deleted, or archived with its runner key revoked, no runner can connect to it again. The session is then deleted or archived without its machine, and the log says `Machine given up: its environment takes no runner again` with the session and environment. The container on your host is removed when its runner stops; if the runner was killed, remove it there yourself.

Config changes: none.
