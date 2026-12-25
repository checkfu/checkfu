# Name a child Automation by its file

In project files, `automation_id` in a `run` step, an `each` step's `run` action and a `parallel` branch now takes the path of another Automation file, and `agent` in a `batch` step takes the path of an Agent file. `checkfu apply` creates the named file first, and `checkfu export` writes the paths back. `apply --prune` no longer archives an Agent or Environment that a `batch` step still uses.

Config changes: none
