# The agent is told about every file it does not get

- A chat conversation holds 32 files. A file past that is now named in the message with the real reason, so the agent can ask for a new thread. It said only that the file could not be mounted.
- A chat file with a name too long for a machine (255 bytes, about 85 Japanese characters) now arrives under a shortened name with its ending kept.
- Commands do not see a mounted File, Artifact or Skill file whose name is too long for a machine. The next command's result now names each one, as it did for memory. The agent's `read` tool still reaches them.

Config changes: none
