# The app and CLI no longer use the agent harness

The app, `checkfu apply`, `checkfu run` and exported agent files leave `harness` out. Lock files keep their hashes, so an unchanged agent still shows as unchanged.

Breaking: `harness` may be missing from an agent and from a session's runtime in API responses and SDK types. Do not require it; its value was always `pi`.

Config changes: none.
