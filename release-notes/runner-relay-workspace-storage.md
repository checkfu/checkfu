# A runner can relay a self-hosted machine's workspace storage calls

`POST /v1/environments/{environment_id}/sessions/{session_id}/egress` now also takes a `x-checkfu-relay-url` on `http://checkfu-storage.internal`, which reaches that session's own workspace storage, the same storage a Checkfu-hosted machine saves its workspace to as commits. Any other http URL is still refused with `400`. This is the first step toward commit-backed workspaces on self-hosted environments.

Config changes: none.
