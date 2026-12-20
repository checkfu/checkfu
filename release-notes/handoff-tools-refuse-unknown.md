# An agent's handoff_tools must name its own tools

Creating or updating an agent whose `handoff_tools` names no platform, browser or custom tool of the agent answers 400, naming the unknown names. Agents with MCP servers or OpenAPI toolsets are not checked, since those tool names are known only when reached.

Config changes: none
