# Message an agent in one call

`POST /v1/agents/{id}/message` sends one message to an agent and answers with `{ session_id, run_id, status, text }`. The session is the one `key` holds for that agent, or a new one in the workspace's default environment, so a follow-up with the same key continues the conversation. The request waits up to `timeout_ms` (60 seconds by default, 120 at most) for the run to settle. A run that stops to wait for a tool confirmation or a custom tool result answers `requires_action` instead of waiting. The MCP server offers the same thing as its `message` tool.

Config changes: none
