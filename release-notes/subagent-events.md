# See a subagent start and stop from the session that started it

The `agent.tool_result` of a `subagent_start` call carries `subagent_session_id`, the session the subagent runs in. When a turn of that session ends, the parent's event log gets `session.subagent_idle` with `subagent_session_id`, `subagent_turn`, `subagent_stop_reason` and `subagent_usage`. It does not start a turn of the parent. Before, a client had to read the id out of the result's text, and nothing in the parent's stream said a subagent had stopped.

`GET /v1/capabilities` lists `subagent_events` on servers that have this.

Config changes: none.
