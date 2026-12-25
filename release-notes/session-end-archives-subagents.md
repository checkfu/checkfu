# Every end of a session archives its subagents

Archiving or deleting a session, also by its timer or at the end of a `POST /v1/runs` run, archives the subagent sessions it started, and theirs. That includes a subagent a running turn starts while the session is being deleted. As before, subagent sessions are archived, not deleted.

Config changes: none.
