# Restoring an agent version checks what it uses

`POST /v1/agents/{agent_id}/rollback` answers 400 when the version you want back uses a skill, subagent or memory store that is gone or archived, and names it. The agent then keeps its current version. Every new session of such a version would be refused.

Breaking: `POST /v1/agents/{agent_id}/rollback` answers 400 in these cases where it answered 200. Restore a version whose skills, subagents and memory stores still exist, or update the agent instead.

Config changes: none
