# Project locks remember which workspace owns the resources

The CLI now checks the workspace before applying a project, including when an API key selects the workspace. A mismatch blocks even a single new file or a pending create under `--force`. Use a separate `--lock-file` for a second workspace.

Breaking: New project locks use version 3 when the server reports the workspace ID. Upgrade all CLI installations that share the lock before committing it. A version 3 lock requires a server that reports the workspace ID. Before upgrading older locks, confirm any pending creates in their original workspace.

Config changes: none
