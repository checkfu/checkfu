# Restoring an agent version checks what it uses

`POST /v1/agents/{agent_id}/rollback` answers 400 when the version you want back uses a skill, subagent or memory store that is gone or archived, and names it. The agent then keeps its current version. A memory store that the current version names too does not stop the rollback.

Breaking: a rollback to an agent version that uses a skill, subagent or memory store that is gone or archived answers 400, where it answered 200. To get the old settings back, update the agent with them and leave out the missing part.

Config changes: none
