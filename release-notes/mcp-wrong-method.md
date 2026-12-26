# Name a path's methods when the wrong one is used over MCP

A call over MCP to a path that exists, but not with that method, now says which methods the path takes and what each does: `MCP has no endpoint PUT /v1/sessions/{session_id}/workspace/files. This path takes GET (List a session's workspace files), POST (Write a file into a session's workspace), …`.

Config changes: none.
