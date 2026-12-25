# A refused first turn names the session that was opened

When a request opens a session and the workspace does not start its first turn, because it is paused or already runs its limit of sessions, the answer names the session and says to send the message to it. This now also holds for `POST /v1/agents/{agent_id}/message`. The answer mentions repeating the request only when it had a `key` or an `Idempotency-Key`, because a repeat without one makes a second session.

A subagent gets its task also when the call that starts it is repeated after an interruption. When its first turn is refused, the agent is told to send the task to that subagent later.

Config changes: none.
