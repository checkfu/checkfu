# Events name the view a connected MCP server offers

Some MCP servers send a small app with a tool's result, as a `ui://` resource. Create a session with `client_capabilities: ["mcp_views"]` when your client can show such a view. Checkfu then tells the session's MCP servers that views are shown, and `agent.mcp_tool_result` carries `ui`: the server's name in the session, the view's address, and its content type when the server stated it with the result.

The text the model reads is unchanged. A fork and a subagent session keep the setting. A session created without it gets text results as before, and its servers are not told about views.

Checkfu passes the address on. It does not check or draw the view.

Config changes: none.
