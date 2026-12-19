# Only the root key archives, restores or deletes a workspace

A named API key, pinned to one workspace or not, now gets `403 permission_error` on `POST /v1/workspaces/{workspace_id}/archive`, `/restore` and `DELETE /v1/workspaces/{workspace_id}`, like `limits` and `admission`. Deleting a workspace archives the keys pinned to it, so they no longer list as active. Use the deployment's root key for these calls.

Config changes: none
