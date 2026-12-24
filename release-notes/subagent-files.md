# List subagents by file in a project

In a `checkfu apply` project, `subagents.agents[].agent_id` can be the path of another Agent file, such as `./researcher.md`. Before, it had to be the ID of an Agent that already existed, so a project with subagents could not be applied to a new deployment. `apply` creates the subagent first and updates the Agent that lists it when the subagent changes. `checkfu export` now writes these paths too.

Config changes: none
