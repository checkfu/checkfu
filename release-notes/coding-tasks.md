# Delegate a coding task

POST /v1/coding_tasks with an agent ID, repository URL, task, mode and budget_micro_usd. The returned session ID identifies the first run and its branch. Repeat the request with the same Idempotency-Key to resume tracking it. The budget caps model requests, with machine usage billed separately.

Use patch for read-only repository access. Use pr with a narrowly scoped credential to authorize the agent to push its branch and open a pull request. The agent reports the summary, test outcome and pull request URL. A completed run does not guarantee a pull request or a commit. Verify the reported link and review the changes.

Subscribe to signed session.status_idled and session.status_terminated webhooks. GET /v1/coding_tasks/{session_id} distinguishes pauses from completion. After completion, wait for artifacts to leave pending. GET /v1/coding_tasks/{session_id}/artifacts?kind=diff returns a file for git apply. Use kind=patch for git am on a linear commit history. Download the file through /v1/files/{file_id}/content. Uncommitted edits are excluded. Normal session output limits apply.

Config changes: none.
