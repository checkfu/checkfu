# A session's first run no longer counts the repository clone as its change

A session's Changes listed every file of its cloned repository as new in its first run, so a real repository showed thousands of files for a turn that only read. The workspace is now saved right after the repository is cloned and before the agent's first tool call, and that save is the starting point of run 1: its diff holds only what the agent changed. A repository added to a session after its first turn is still listed in the run that cloned it.

Config changes: none
