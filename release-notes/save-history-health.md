# Saves that never reach a workspace's history show up

When a session's workspace agent fails to commit three times in a row, the deployment logs `workspace.save.history_failing` at error level and tells the model once that files, restores and forks show an older save. A save that falls back to an archive no longer resets that count. `checkfu doctor --probe --workspace` has each probe session write a file and fails unless its workspace saved a commit.

Config changes: none
