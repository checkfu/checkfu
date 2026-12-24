# The app and CLI no longer use the agent harness

The app, `checkfu apply`, `checkfu run` and exported agent files leave `harness` out. Lock files keep their hashes, so an unchanged agent still shows as unchanged.

In the SDK types, `harness` on an agent and on a session's runtime is now optional.

Config changes: none.
