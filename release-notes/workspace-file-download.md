# The SDK and the CLI download a workspace file of any size

`client.sessions.workspace.download(sessionId, { path, at_commit })` in the Effect SDK, and `download` (a streamable `Response`) and `downloadBytes` in the Promise SDK, call `GET /v1/sessions/{session_id}/workspace/files/raw`. They download a file of the session's saved workspace whole, or one byte range of it with a `Range` header, and optionally as it was at an earlier commit. `checkfu sessions:workspace download-file --session-id ID --path PATH [--at-commit COMMIT] [-o PATH]` writes the file to disk, checked against its size and sha256, and refuses to overwrite a file.

Config changes: none.
