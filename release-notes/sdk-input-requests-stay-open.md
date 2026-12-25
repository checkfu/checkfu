# Local tools leave an MCP server's question to a person

`runWithLocalTools` answered an MCP server's request for a person's input with an error, which declined it before anyone saw it. It now returns with `requires_action` and the request in `pendingIds`, or reports it to `onRequiresAction`. Its event has the server's name in `mcp_server_name`. `resumeToolCalls` returns such a call as `unhandled`, also when one of your handlers has the same name as the server's tool.

Config changes: none.
