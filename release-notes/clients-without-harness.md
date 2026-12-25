# The app and CLI no longer use the agent harness

The app, `checkfu apply`, `checkfu run` and exported agent files leave `harness` out. Lock files keep their hashes, so an unchanged agent still shows as unchanged.

Breaking: agents, a session's `agent` and a session's `runtime` have no `harness` in API responses and SDK types. Its value was always `pi`; remove the code that reads it.

Config changes: none.
