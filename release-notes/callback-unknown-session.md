# A tool callback for an unknown session stores nothing

`POST /v1/sessions/{session_id}/tool_callbacks/{custom_tool_use_id}` takes the call's own token instead of an API key. It now checks that the session exists before it opens the session's storage, and answers 401 otherwise. Before, a request with a made-up session ID was refused too, but left an empty session object behind.

Config changes: none
