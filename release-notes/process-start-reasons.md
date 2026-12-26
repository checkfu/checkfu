# Starting a background process says why it failed, and when it may have started

When `POST /v1/sessions/{session_id}/processes` cannot start a process, its answer says why:

- When the machine cannot be started or its runner does not call, the answer is `503` with the reason. The process did not start.
- When the workspace is paused, the answer is `409` with the code `workspace_paused`.
- When the machine was replaced, the answer is `409` and says what became of the workspace.
- When the answer to a start was lost, it is `503` and says that the process may be running. List the Session's processes before you start it again.

Config changes: none.
