# An MCP server on the 2026-07-28 protocol can ask the person for input in the middle of a tool call

The client declares form elicitation on 2026-07-28 connections. When a tool call comes back as input_required, the session parks it. It stops with `requires_action` and an `agent.custom_tool_use` that carries the tool's name, `mcp_server_name` and `input.input_requests`. The person answers with a `user.custom_tool_result` whose text is the elicitation result, for example `{"action":"accept","content":{"seat":"12A"}}`. The call is then sent again with those input responses and the server's request state. Unattended sessions and automation steps decline at once. A server that asks again after the answer is declined.

Config changes: none
