# Delegate a coding task with a named MCP tool

The MCP server has two more tools. `delegate_task` hands one change in a GitHub repository to an agent and returns the task's ID. `task_status` reads how the task stands, and returns the change itself as a diff or patch once it is saved. An MCP client no longer has to find both routes with `search` first. `delegate_task` is marked destructive, since a task in `pr` mode pushes a branch.

Config changes: none.
