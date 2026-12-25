# A custom tool can wait until the model looks for it

Set `deferred: true` on a custom tool to keep its description and `input_schema` out of the model's context until `tool_search` finds it by name or description. Use it for an agent with many custom tools, of which a turn needs few. MCP and OpenAPI tools already work this way.

Config changes: none.
