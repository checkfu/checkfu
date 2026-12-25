# Keep files and artifacts reachable after an interrupted save

If a save was interrupted just after it stored a file or an artifact, saving again reported success, but in a workspace other than the default one the file or artifact could not be found by its id. Saving now records its workspace first, so it can be found.

Config changes: none
