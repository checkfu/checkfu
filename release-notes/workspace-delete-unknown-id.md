# Deleting a workspace that never existed answers 404

`DELETE /v1/workspaces/{workspace_id}` and `checkfu workspaces delete` reported success for any id, also a mistyped one. They now answer 404, like deletes of sessions, webhooks and vaults, and the CLI exits with an error. Deleting a workspace that is already deleted or is being erased still succeeds.

Breaking: a script that deletes workspace ids that may never have existed has to accept the 404.

Config changes: none.
