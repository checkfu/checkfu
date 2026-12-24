# Fork a session with its own model, instructions and tools

`POST /v1/sessions/{session_id}/fork` takes `overrides`, the same `model`, `effort`, `system`, `mcp_servers` and `tools` that session create takes, and `model_spend_limit_micro_usd`. The fork starts with them, and anything left out stays as the source has it. Before, a fork always ran what its source ran, so a side question needed further calls to change its tools, and its system prompt could not change at all.

`GET /v1/capabilities` lists `fork_overrides` on servers that have this.

Config changes: none.
