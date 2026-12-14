# See what a session run changed in its workspace

`GET /v1/sessions/{session_id}/runs/{run_id}/diff` (`sessions.runs.diff` in the SDK, `checkfu sessions:runs diff` in the CLI) lists the files a run added, changed or deleted in the session's workspace, with a unified diff of the text files.

Config changes: none
