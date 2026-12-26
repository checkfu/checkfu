# `checkfu apply` reads nested folders and protects moved files from `--prune`

- A file's kind comes from the nearest folder above it with a known name, at any depth: `agents/team/support.md` is an Agent. Files inside a Skill's folder belong to the Skill and are not applied.
- When `apply` skips a file that looks like a resource, such as `agent/helper.md`, it names the file on standard error.
- `--prune` stops with exit code `2` before any change when a tracked file is missing and a skipped file may be the same resource in another folder. The message names both and tells how to keep the resource.
- A lock file with git conflict markers says to keep the entries of both sides. When several files have the same problem, the message says it once.

Breaking: files that used to be skipped are now read. A parked `automations/disabled/report.yaml` is created by the next `apply`, and its schedule starts. `agents/shared/notes.yaml` is read as an Agent and refused if it is none. Move such files out of these folders, and run `checkfu apply . --dry-run` before your first `apply` with this version.

Config changes: none
