# A machine starts without its saved dependency folders when they cannot be unpacked

A Session's machine starts with all other files when its saved dependency folders, such as `node_modules` or `.venv`, cannot be unpacked. The agent is told once, with its next command, to install the dependencies again. The machine reports it as `workspace.machine.dependencies_lost`.

When the last dependency folder of a workspace is deleted, the next machine starts without one.

The saved folders are kept when they may be good. If the storage does not answer, the start fails and is tried again. If the machine could not write them, for example because its disk is full, no later save replaces them until a machine has restored them.

Config changes: none
