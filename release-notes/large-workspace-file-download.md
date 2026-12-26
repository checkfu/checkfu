# A saved workspace file downloads at any size

`GET /v1/sessions/{session_id}/workspace/files/raw`, and `checkfu sessions:workspace download-file` with it, sends a file over 256 KiB straight from storage as it is read, whole or by range. The object that keeps the workspace used to hold the whole file in memory and answer in one message, so a file too large for that could not be had, not even by range. This also holds for a file at an earlier commit.

When storage does not answer, the request gets `503` with `Workspace storage is unavailable. Retry the request.`

Config changes: none.
