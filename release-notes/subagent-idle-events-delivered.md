# A session is told when its subagents finish

A session that started a subagent now gets a `session.subagent_idle` event when the subagent's turn ends. The API description listed the event, but it never arrived.

Config changes: none
