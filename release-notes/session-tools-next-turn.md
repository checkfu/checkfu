# A session's changed tools apply from its next turn

When you replace a session's `tools` or `mcp_servers`, or move it to another Agent version, the next turn runs with exactly those custom tools, MCP servers, HTTP APIs and browser tools, and with their approval policies. An empty list means none. While a turn runs, the change answers `409`. A turn that waits for an answer keeps the tools it started with; a move to another version answers `409` then too.

Config changes: none.
