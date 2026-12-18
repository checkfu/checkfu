# A session's tool calls reach its event log while the turn runs

A tool call's `agent.tool_use` and `agent.tool_result` events used to be written together when the turn settled or paused, so a session that ran many commands looked silent until the end and every call carried the turn's end as its `created_at`. They are now written as each call ends, to the log and to the event stream, under the same event ids as before; the settled turn writes no call twice. A call's two events are still written together, when the call ends and not when it starts. Nothing needs to change in a client.

Config changes: none
