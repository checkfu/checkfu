# A file copied before the machine starts reaches the machine

A `copy_file` call that ran before the session's machine started was not marked as a local write, so the machine then started from the earlier save and the copied file was missing in `bash`. It is now saved and carried into the machine like a file written by `write` or `edit`.

Config changes: none
