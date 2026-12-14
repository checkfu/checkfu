# Stop what is already running in a paused workspace

Pausing a workspace refuses new work but leaves running work alone. Send `"stop_running_work": true` with `"new_work": "paused"` on `POST /v1/workspaces/{workspace_id}` to also interrupt every running turn and cancel every queued, running or waiting automation run. The stop continues after the response, and `admission.stop` on the workspace reports when it completes.

Config changes: none
