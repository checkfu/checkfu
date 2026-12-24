# Refusals name the field and the server

A request that fails validation now names the field the way you write it: `at scopes[0]` or `at events[0].content`, instead of `at ["scopes"][0]`. The API, the CLI, MCP and the SDKs all use the same form. The Python client shows the new form in its errors; an older Python client talking to this server leaves such a message out of the error text and keeps it in `error.body`.

When an MCP server cannot be reached, the error names its host and says to check its URL and that it is running. Before, it repeated the runtime's internal error and a reference number.

Three smaller changes:

- `subagents.max_concurrent` may be left out of an agent, and is then 4.
- A budget with a `hard_limit` of 1 and no `soft_limit` gets a `soft_limit` of 1. It was 0, so the budget reported its warning threshold as reached before anything was spent.
- The API reference says that a workflow step's `started_at` and `finished_at` are milliseconds since the Unix epoch.

Config changes: none.
