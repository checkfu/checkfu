# A waiting tool call says until when it can be answered

When an Agent sets `requires_action_timeout_seconds`, the `agent.mcp_tool_use` or `agent.custom_tool_use` event of a call that waits for an answer now carries `expires_at`. From that time the call takes no answer and the turn goes on without it. The time is fixed when the call starts to wait, so an answer to another call of the turn does not move it.

Without a timeout the field is absent, and the call waits until it is answered or the turn ends. It is also absent on events recorded before this release.

Config changes: none.
