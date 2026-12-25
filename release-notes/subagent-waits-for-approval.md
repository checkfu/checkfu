# An agent sees that its subagent waits for an approval

When a subagent's turn stops for an approval or for an answer to a tool call, `subagent_wait`, `subagent_read` and `subagent_list` now say so, and say that the answer is given in the subagent's own Session. Before, they said the subagent was idle.

Config changes: none.
