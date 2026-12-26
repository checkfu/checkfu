# Deleting a workspace that never existed answers 404

`DELETE /v1/workspaces/{workspace_id}` and `checkfu workspaces delete` reported success for any id, also a mistyped one. They now answer 404, like deletes of sessions, webhooks and vaults, and the CLI exits with an error. Deleting a workspace that is already deleted or is being erased still succeeds.

Breaking: `DELETE /v1/workspaces/{workspace_id}` answers 404 for an id that never existed, and `checkfu workspaces delete` exits with an error, where both reported success. A script that deletes such ids has to accept that.

Config changes: none.
