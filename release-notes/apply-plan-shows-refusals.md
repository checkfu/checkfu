# The `checkfu apply` plan shows more of what would fail

`checkfu apply` now finds these before it changes anything, and `--dry-run` shows them:

- A pinned Agent version that the Agent will not have, for example when an exported workflow is applied to an empty workspace. The message names the file and the version.
- A webhook URL that is not public HTTPS.
- A retired model on a new Agent, or on one that changes its model.

Two plan rows carry a warning and are still applied: a new model that the deployment does not list, and a new file with the name of a resource that the lock file does not list.

Breaking: `checkfu apply` refuses a workflow whose `batch` step pins an Agent version that the Agent will not have, and exits 2. Before, the Automation was saved and the items of that step failed. Pin a version that exists, or leave the version out.

Config changes: none
