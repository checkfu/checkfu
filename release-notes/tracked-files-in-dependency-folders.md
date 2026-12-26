# A saved workspace keeps tracked files in dependency folders

A save of the workspace leaves out folders named `node_modules`, `.venv`, `target`, `.next` and `__pycache__`. They go into a separate archive when the machine sleeps, up to 2 GiB. A file in such a folder that its Git repository tracks, such as `src/target/linux.rs`, is now saved with the rest of the workspace, after every command.

- This also holds for linked worktrees and submodules inside the workspace.
- A new file in such a folder is saved this way once it is added with `git add`. Until then it is only in the archive.
- When the archive is restored, it no longer replaces a file that the workspace's last save already put there.
- A tracked file over 512 MiB in such a folder is only in the archive. When these files together take a save over its limits, all of them are, and the rest of the workspace is saved as usual.
- When the repository's index cannot be read, the folders are left out by their name as before. A repository with a split index (`core.splitIndex`) may have some of its tracked files left out too.

The rule is part of the machine image. A machine that already runs keeps the old one until the session starts its next machine.

Config changes: none.
