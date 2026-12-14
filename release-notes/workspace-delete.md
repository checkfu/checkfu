# Deleting a workspace now purges its data

`DELETE /v1/workspaces/{workspace_id}` used to hide the workspace and keep its data. It now deletes the workspace's sessions with their workspace files, deletes its vaults and erases their secrets, cancels its unsettled automation runs, and removes its usage and audit records. The purge continues after the response and survives a restart: the workspace reads with status `erasing` until it is done, then as not found.

Config changes: none
