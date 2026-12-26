# Bring a subagent's file changes back to the parent

An Agent with `subagents` gets two more tools. `subagent_diff` reads what a subagent changed in its own copy of the workspace. `subagent_merge` brings those changes into the parent's workspace as one commit, which `workspace_restore` can undo.

A text file both changed is merged by lines. Where both changed the same lines, the parent's version stays and the subagent's is written beside it as `<file>.<subagent ID>`. A binary file both changed stays as the parent had it. Only files under `/workspace` come over, not git commits.

A merge or a restore is refused when the workspace could not be saved as a commit, such as when it holds a file over 512 MiB or when the machine's image has no workspace agent. `POST /v1/sessions/{session_id}/workspace/restore` answers 409 then. Before, a restore went ahead and left out what only the saved archive held. A command or file edit sent while a merge or a restore runs waits for it and sees its files. Before, a restore could be lost to such a command, and such an edit could be left out of the saved files.

Breaking: `subagent_diff` and `subagent_merge` are now reserved, so a custom tool cannot use either name. Rename a custom tool that has one of them.

Config changes: none.
