# Bring a subagent's file changes back to the parent

An Agent with `subagents` gets two more tools. `subagent_diff` reads what a subagent changed in its own copy of the workspace. `subagent_merge` brings those changes into the parent's workspace as one commit, which `workspace_restore` can undo.

A text file both changed is merged by lines. Where both changed the same lines, the parent's version stays and the subagent's is written beside it as `<file>.<subagent ID>`. A binary file both changed stays as the parent had it. Only files under `/workspace` come over, not git commits.

`subagent_diff` and `subagent_merge` are now reserved, so a custom tool cannot use either name.

Config changes: none.
