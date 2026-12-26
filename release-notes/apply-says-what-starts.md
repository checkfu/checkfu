# Apply says when a new Automation starts by itself

When `checkfu apply` creates an Automation with a schedule, platform triggers or polling, the plan row and the result row now say in `reason` that it is active at once. For a schedule they name the next run in its time zone, and they give the command that pauses it. `--dry-run` shows this before anything is created.

Config changes: none
