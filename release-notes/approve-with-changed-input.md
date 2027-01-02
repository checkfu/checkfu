# Correct a call and approve it in one answer

A `user.tool_confirmation` with `result: "allow"` takes an optional `edited_input`: the whole input the call runs with, in place of the agent's. Before, a person who wanted one word changed had to deny the call and wait for the agent to ask again.

It works for tools of MCP servers and OpenAPI toolsets. The input is checked against the tool's own input schema, and one that does not fit, or that is sent for a built-in tool, a browser step or a denied call, is refused with `400` while the call goes on waiting. Calls that were already waiting when the server was upgraded cannot be changed either.

The recorded event keeps both `edited_input` and the agent's `original_input`, and the agent is told its input was changed. Changing an input needs an API key: a session token is refused with `403`, and approvals in a chat channel allow or deny the call as it is.

Config changes: none.
