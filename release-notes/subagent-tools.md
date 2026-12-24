# A listed subagent can use MCP servers and APIs

An Agent named in `subagents.agents` may now have MCP servers, OpenAPI toolsets, and custom tools with a `url`. Before, saving a parent that listed such an Agent failed with `400`, and only built-in tools were allowed.

The subagent's credentials come from the parent Session's Vaults, so it reaches nothing the parent could not. Each server or toolset must match exactly one credential there. A custom tool without a `url` is still refused, because no app reads the subagent's Session to answer it.

Config changes: none.
