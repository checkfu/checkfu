# A saved workspace keeps tracked files in dependency folders

A save of the workspace leaves out folders named `node_modules`, `.venv`, `target`, `.next` and `__pycache__`. They go into a separate archive when the machine sleeps, up to 2 GiB. A file in such a folder that its Git repository tracks, such as `src/target/linux.rs`, is now saved with the rest of the workspace, after every command.

- This also holds for linked worktrees and submodules inside the workspace.
- A new file in such a folder is saved this way once it is added with `git add`. Until then it is only in the archive, as of the machine's last sleep and only when the archive fits its 2 GiB.
- When the archive is restored, it no longer replaces a file that the workspace's last save already put there.
- A save takes up to 2,000 tracked files in these folders, and up to 512 MiB of them together. When there are more, it takes none of them, and the rest of the workspace is saved as usual. The same holds when they take a save over another of its limits. A single file over 512 MiB is left out by itself.
- Files left out this way are only in the archive, as of the machine's last sleep and only when the archive fits its 2 GiB. They are saved with the workspace again once there are few enough, or, after another limit, on the session's next machine.
- When the repository's index cannot be read, the folders are left out by their name as before. A repository with a split index (`core.splitIndex`) may have some of its tracked files left out too.

The rule is part of the machine image. A machine that already runs keeps the old one until the session starts its next machine.

Config changes: none.
