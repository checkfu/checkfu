# Read one person's usage

`GET /v1/usage` takes `actor`, as `GET /v1/runs` does: the answer holds the model requests, tokens and cost of the turns that person opened, for up to 400 days. Usage recorded before v0.0.9 names no person and is not in this answer; `group_by=actor` shows it under the `null` key. It is in the CLI as `checkfu usage list --actor`, in the `usage_listUsage` MCP tool, and in the TypeScript and Python SDKs. Machine and agent time are not kept per person and are 0 in that answer. `actor` cannot be combined with `group_by=model`.

Config changes: none
