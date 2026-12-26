# An agent can clear a full machine disk, and is told when memory ran out

- **Full disk.** Commands still run when the machine's disk is full, so the agent can delete files. It is told that the disk has no room and that the workspace cannot be saved until there is. Before, no command ran, and the agent read only "[Exit code 1.]".
- **Out of memory.** A command that was killed with exit code 137 now says that the machine usually ran out of memory.

This holds for Checkfu's own machines and for self-hosted ones. On a full disk a command's output is kept in memory: a self-hosted container has only its `/dev/shm` for that, which Docker makes 64 MB. When that is full too, the agent is told that the command was not run.

Config changes: none.
