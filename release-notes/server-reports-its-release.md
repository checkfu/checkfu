# The server names its release

`GET /health` now answers `{"status": "ok", "version": "<release>"}`, and the OpenAPI document's `info.version` and the MCP server's `serverInfo.version` name the same release instead of `0.0.1`.

Config changes: none
