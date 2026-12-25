# A subagent does not start once its parent's turn has ended

If a session is archived, deleted or interrupted while `subagent_start` is still opening a subagent, that subagent now gets no task and its session is archived. As before, interrupting a session does not stop subagents that already have their task.

Config changes: none.
