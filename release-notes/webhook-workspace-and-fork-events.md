# Webhooks announce a workspace checkpoint, a restore and a fork

Three event types join the webhook catalog. `workspace.checkpoint` is sent when a session's workspace is saved at the end or pause of a turn (`data.turn`). `workspace.restored` is sent when `POST /v1/sessions/{session_id}/workspace/restore` puts the workspace back to an earlier commit (`data.commit_id` is the new commit, `data.restored_from` the one asked for). `session.forked` is sent for the new session when `POST /v1/sessions/{session_id}/fork` makes it (`data.forked_from_session_id`, and `data.at_seq` when given). All three name the session in `id`, so a webhook limited to that session or its agent receives them. Subscribe to them by name or with `["*"]`.

Config changes: none
