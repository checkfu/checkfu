# MCP refuses the operations it excludes

`execute_read` and `execute_write` now forward only the operations `search` lists. API keys, custody rewrap, vault credential secrets, provider credentials, webhook signing-secret rotation and other excluded routes answer `permission_error` "not available over MCP; use the dashboard, CLI or HTTP API" without calling the API. `POST /v1/webhooks/{webhook_id}/rotate_secret` is no longer offered over MCP; rotate signing secrets from the dashboard, CLI or HTTP API.

Config changes: none
