# Delegate a coding task with a named MCP tool

The MCP server has two more tools. `delegate_task` hands one change in a public GitHub repository to an agent and returns the task's ID. `task_status` reads how the task stands, and returns the change itself as a diff or patch once it is saved. An MCP client no longer has to find both routes with `search` first.

A pull request or a private repository needs a repository token, which no MCP tool takes: start those tasks with the API, CLI or SDK.

Config changes: none.
