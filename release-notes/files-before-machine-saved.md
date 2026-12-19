# Files written before a session's machine starts are saved with their turn

A turn whose tools only read and write files, without running a command, now saves those files when it ends, as a turn that ran a command does. Workspace files, search and the run's diff show them at once, and a later turn that starts the machine no longer reports them as its own changes.

Config changes: none
