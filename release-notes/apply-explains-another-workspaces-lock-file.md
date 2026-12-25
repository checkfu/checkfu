# `checkfu apply` explains a lock file from another workspace

When the workspace has none of the resources in the lock file, the plan now says that the lock file may belong to another workspace and that `--lock-file` with a new name creates the resources there. Before, it said that they were archived or deleted and suggested `--force`, which would have replaced the first workspace's entries in the lock file.

Config changes: none
