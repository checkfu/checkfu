# A slow end-of-turn workspace save is finished later instead of dropped

The workspace save at the end of a turn (the workspace checkpoint, its commit for the run's diff, and the sync of read-write memory mounts) had five seconds, and a save that took longer was dropped without a word. Now it is recorded as pending, a warning is logged with the session ID, and the session's workspace object finishes it from a scheduled callback with a one-minute budget, up to three times, before recording it as failed and logging an error. A newer turn's own save takes the place of a pending one.

Config changes: none
