# Delete and move files in a session's workspace

`DELETE /v1/sessions/{session_id}/workspace/files?path=…` deletes one file, and `POST /v1/sessions/{session_id}/workspace/files/move` moves or renames one. Both save the change as a commit, so restoring an earlier commit undoes it. Before, only writing a file was possible, and removing one took a turn of the agent.

An existing API key with the `sessions:write` scope can delete and move workspace files from this release on, without being changed. Such a key could already write them.

Writing, deleting and moving take `expected_sha256`, which refuses the change with `409` when that file is not the one you last read, whatever else in the workspace has changed. `null` on a write means the file must be new. Reading or writing a file answers its `sha256`. `expected_commit` still refuses a change when anything has moved on.

`GET /v1/capabilities` lists `workspace_edit` on servers that have this.

Config changes: none.
