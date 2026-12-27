# The CLI wait timeout covers the final result

`checkfu sessions wait --timeout` now applies one deadline to the session and its final event and run lookups. If the session settled but the result is still unavailable at the deadline, the command exits with code `7` and leaves stdout empty.

Config changes: none.
