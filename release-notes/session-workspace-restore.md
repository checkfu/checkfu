# Restore a session's workspace to an earlier commit

`POST /v1/sessions/{session_id}/workspace/restore` with a `commit_id` from the workspace's commits puts the session's saved files back to that commit while no run is going. The restore is saved as a new commit, so it can be undone, and the next run starts from the restored files.

Config changes: none
