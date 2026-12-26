# `checkfu apply --prune` keeps a resource whose file only moved

When a file moved from `agents/support.md` to `agents/team/support.md`, or was renamed, `checkfu apply . --prune` created a second Agent and archived the first. It now stops with exit code `2` before any change when a tracked file is missing and a new file has the same content, or the same name inside it. The message names both files and the key to rename in `checkfu-lock.json`, so the resource keeps its ID and history.

Breaking: a job that renames files, or replaces a resource by a new file of the same name, and runs `checkfu apply . --yes --prune` now exits `2`. Rename the key in `checkfu-lock.json` as the message shows and apply again, best in the same commit as the move, or, to replace the resource, run `checkfu apply . --yes` first and then again with `--prune`.

Config changes: none
