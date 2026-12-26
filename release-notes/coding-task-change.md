# A coding task no longer loses its change

- A task that stopped at its budget or its limit of tool calls said `artifacts: none` while its change was still being saved. It now says `pending` until the change is saved, then `available`. `pending` ends at most four minutes after the run, also when the save was lost.
- Commits that the agent made on a branch of its own are part of the task's diff and patch. Before, the task said `none`.
- The diff applies with `git apply` whatever git settings the agent's machine has.
- With MCP, `task_status` with `changes: "patch"` says to ask for the diff when the history has a merge. Before, it returned `null`.

The values of `artifacts` are the same as before. The guide says what to poll for.

Config changes: none
