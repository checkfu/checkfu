# A workspace deletion refuses what arrives late

Creating an Agent, Environment, Vault, Automation or Session in a workspace whose deletion has begun now answers `409` with `Workspace {id} is being erased.`, as creating a Memory Store already did. Before, a request already under way when the deletion began could store its resource and answer `201`, or `500` for a session.

An erased Automation accepts no more writes, so a script that was still running can no longer store its state there after the deletion.

A deletion that was under way when the server was upgraded starts again from its first step, so it also erases the Automations, runs and memory history that the earlier release left out.

Deleting a workspace also clears the SHA-256 of each deleted file.

Config changes: none.
