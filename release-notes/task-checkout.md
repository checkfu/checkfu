# Coding tasks identify their working branch

The agent now sees the task branch alongside its starting revision, including when a task starts from a pull request. Tasks that reuse a checkout keep its warnings about missing submodules and Git LFS files.

If the starting branch is named `checkfu`, the fresh clone names its local copy `checkfu-base` to leave room for `checkfu/<session_id>`. The source repository stays unchanged.

Config changes: none.
