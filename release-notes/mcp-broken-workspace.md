# MCP says what to do when something waits or is turned off

- The MCP `message` tool returns `next` when an agent waits for an approval or a tool result: where to read the waiting call, how to answer it, and that another message ends the wait without running the call.
- The texts of these endpoints name the next step: listing sessions that wait, answering a tool call, finding a refused credential in a session's events, a webhook that was turned off, an automation run that waits for approval, and a full memory store.
- MCP `search` ignores the question words why, what, which, was and not.

Config changes: none.
