# Deleting a session archives its subagent sessions first

Deleting a session now archives the subagent sessions it started, and theirs, before the session itself is deleted. If the request fails partway, send it again: it archives the rest and then deletes the session. As before, subagent sessions are archived, not deleted.

Config changes: none.
