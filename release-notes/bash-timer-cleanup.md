# Release the timer when bash finishes

A bash call with `wait_seconds` could leave a sleeping timeout process on the machine for up to an hour after the command finished. Completing the command now stops the timer too.

Config changes: none.
