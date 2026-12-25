# An Agent file can mount a Memory Store by its file

In a project, an Agent's `memory_stores` entry can name a Memory Store file, as in `memory_store_id: ../memory_stores/notes.yaml`. `checkfu apply` creates the store first and mounts the ID that the lock file in use records for it, so one project applies to several deployments. `checkfu export` writes the mount by file when it exports the store too, and `checkfu agent info` accepts it. `checkfu apply` on a folder without project files says what a project holds and names `checkfu export`.

Config changes: none
