# A message to an agent says why it was stopped

The answer of `POST /v1/agents/{agent_id}/message`, and of the MCP tool `message`, now has `stop_reason`, with the values a run uses. It is null after a normal reply.

When a spend limit stopped the agent, that answer and the session run also have `budget_stop`. It names the budget, or says that the session's own limit was reached. It holds no amounts.

Config changes: none
