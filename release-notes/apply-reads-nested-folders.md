# `checkfu apply` reads nested folders and protects moved files from `--prune`

- A file's kind comes from the nearest folder above it with a known name, at any depth: `agents/team/support.md` is an Agent. Files inside a Skill's folder belong to the Skill and are not applied.
- When `apply` skips a file that looks like a resource, such as `agent/helper.md`, it names the file on standard error.
- `--prune` stops with exit code `2` before any change when a tracked file is missing and a skipped file may be the same resource in another folder. The message names both and tells how to keep the resource.
- A lock file with git conflict markers says to keep the entries of both sides. When several files have the same problem, the message says it once.

Before you update, run `checkfu apply . --dry-run`: a file such as `agents/shared/notes.yaml`, which used to be skipped, is now read as an Agent. Move files that are not resources out of these folders.

Config changes: none
