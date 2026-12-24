# A listed agent run as a subagent keeps its own settings

When `subagent_start` names an agent from the list in `subagents`, that agent now runs with its own system prompt, model, tools and MCP servers, even when the parent session was created with overrides of its own. Before, the parent session's overrides replaced them. A subagent that is a copy of its parent still gets them.

A subagent also follows what its parent does when nobody is there to answer. In an automation run, an approval or a custom tool call that the run refuses is refused in its subagents too. Before, the subagent waited for a person.

Config changes: none
