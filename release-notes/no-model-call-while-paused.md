# A paused workspace starts no compaction or decision

`POST /v1/sessions/{session_id}/compact` and `POST /v1/decisions` answer `409 workspace_paused` while the workspace is paused, as a new turn does. A run that is already going still gets its decisions. Clearing a session's context with `reset-context` still works.

Breaking: `compact` and `decisions` requests to a paused workspace answer 409. Send them again after the workspace resumes.

Config changes: none
