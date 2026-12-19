# Write a file into a session's workspace

`POST /v1/sessions/:session_id/workspace/files {path, content, encoding?, expected_commit?}` writes one file, up to 1 MiB, under `/workspace` and saves it as a commit. The agent's next command sees it, and the commit log lists it. A write while a run is going waits up to 30 seconds for the run to stop. A path outside `/workspace` answers 400, and an `expected_commit` the workspace has moved on from answers 409.

Config changes: none
