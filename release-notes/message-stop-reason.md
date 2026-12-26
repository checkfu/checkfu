# A message to an agent says why it was stopped

The answer of `POST /v1/agents/{agent_id}/message`, and of the MCP tool `message`, now has `stop_reason`, with the values a run uses. It is null after a normal reply.

When a spend limit stopped the agent, that answer and the session run also have `budget_stop`. It names the workspace budget and holds no amounts. Its `budget` is null when no workspace budget stopped the agent: the session's own spend limit, its parent's, or its workflow run's budget did.

Breaking: `checkfu agents message` now exits `1` when the agent refuses, as `checkfu run` does. It exited `0` before. The text of the refusal still goes to `stdout`.

Config changes: none
