# Restoring an agent version checks what it uses

`POST /v1/agents/{agent_id}/rollback` answers 400 when the version you want back uses a skill, subagent or memory store that is gone or archived, or a model, fallback or model credential that an update of the agent could not set today. The message names it, and the agent keeps its current version. A memory store or model setting that the current version has too does not stop the rollback.

Breaking: a rollback to an agent version that uses a skill, subagent or memory store that is gone or archived, a deleted model credential, or a model that is no longer offered answers 400, where it answered 200. To get the other settings back, send them in an update without the missing part.

Config changes: none
