# An agent sees that its subagent waits for an approval

When a tool call of a subagent waits for an approval or an answer, `subagent_wait`, `subagent_read` and `subagent_list` now say that the subagent is not finished and that the parent agent cannot give the answer. Before, they said the subagent was idle.

A message to such a subagent ends its turn, and the waiting call never runs. That was so before; these tools and the description of `subagent_message` now tell the agent.

Config changes: none.
