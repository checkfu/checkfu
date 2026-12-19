# Compact a session's context, or start it over

`POST /v1/sessions/:session_id/compact` summarizes the older part of the model's context now, with optional `instructions` for what the summary keeps, and returns once the summary is in place. `POST /v1/sessions/:session_id/reset-context` starts the context over from an optional `summary`. Both answer `409` while a turn runs or waits for an action, and every event stays readable.

Config changes: none
