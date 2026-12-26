# The `workspace_paused` error says how to resume

A request that a paused workspace refuses now answers with the request that resumes the workspace: `POST /v1/workspaces/{id}` with `{"admission":{"new_work":"allowed"}}` and the root key. The status and the code stay `409 workspace_paused`.

Config changes: none
