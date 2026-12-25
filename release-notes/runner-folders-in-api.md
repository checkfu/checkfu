# An Environment shows its runner and the folders the runner gives sessions

`GET /v1/environments/{environment_id}` has `runner` for a `self_hosted` Environment: `mounts` (each folder's `name` and `access`) and `seen_at`, or null when no runner called in the last 45 seconds. A runner names its folders in `mounts` when it leases work, and `mounts` is empty for one that does not. `checkfu runner` names the folders of its `--mount` flags. The agent is told which folders it has at `/mnt/host/<name>`, and its file tools work in them. `runner_mounts` in `GET /v1/capabilities` says a server does this.

Config changes: none.
