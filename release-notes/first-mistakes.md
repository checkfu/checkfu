# Advice at the first mistake

`checkfu apply` now finds an automation file that lacks an environment, an agent or a prompt before it creates anything, also with `--dry-run`, and says which file and line to add. Before, it created the files ahead of it and then stopped. A reference to a file that starts at the project's folder instead of the file's own folder is answered with the path to write.

A schedule sent as plain text, such as `0 9 * * 1-5`, is answered with the two types it can have. `checkfu skills` says where Skills are made. The Python SDK's error for `params={"event_deltas": …}` now names the parameter to use, `event_deltas[]`.

Config changes: none
