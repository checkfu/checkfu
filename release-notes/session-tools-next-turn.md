# A session's changed tools apply from its next turn

When you replace a session's `tools` or `mcp_servers`, or move it to another Agent version, the next turn runs with exactly those custom tools, MCP servers, HTTP APIs and browser tools, and with their approval policies. An empty list means none. A turn that is running, or that waits for an answer, keeps the tools it started with.

Config changes: none.
