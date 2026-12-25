# Keep a folder of files from one session to the next

An artifact mounted in a session can now be opened for saving. Give the resource `"access": "read_write"`, and the agent can call `save_artifact` with `save_to` set to the mount path. The files in the directory it names are added or replaced, the paths in `remove` are taken out, and every other file is kept. The result is the artifact's next version, and the next session that mounts the artifact starts from it. The files can be of any type, up to 256 files, 8 MiB each and 64 MiB in total.

Nothing is saved on its own: only a `save_artifact` call makes a version, and every earlier version stays readable.

When another session saved a version in between, files that only one side changed are all kept. If both changed the same file, the save names it and saves nothing. A directory that still holds an older copy of a file another session replaced does not put that copy back. A session remembers 1,024 such copies; a save that would need more is refused and names the files.

Every session that mounts the artifact with `read_write` can replace its files, because only changes made at the same time are refused. If your product serves named users, mount one artifact per user.

A fork, or a subagent, starts with the files of the last ended turn at its starting point. If the session saved the artifact after that turn, the fork or subagent gets it `read_only`, because its files are older than the artifact.

Opening an artifact this way needs the `artifacts:write` scope, on creating or forking a session and on creating or changing an automation. It cannot be combined with a pinned `version`, and an inbound channel cannot use it. Anyone who may send messages to such a session can have its agent save. Subagents may save to the same artifact.

A download link keeps serving the version it was made for, so a save changes nothing that was already shared.

`access` defaults to `read_only`, which mounts an artifact as before.

Config changes: none
