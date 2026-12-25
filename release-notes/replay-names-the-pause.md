# A replay in a paused workspace says so

`POST /v1/sessions/{session_id}/replay` answers `409 workspace_paused` while the workspace is paused, and makes no session.

Config changes: none
