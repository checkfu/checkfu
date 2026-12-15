# A custom tool's url can answer later

A url that answers `202` leaves the call waiting. Each call carries a `callback_token`; post the result once to `/v1/sessions/{session_id}/tool_callbacks/{custom_tool_use_id}` with that token as a Bearer token. A repeated answer, or one after the agent's `requires_action_timeout_seconds`, is refused with 409.

Config changes: none
