# A background process finds the mounted folders from the start

`process_start`, and a process started over the API, now put the session's newest mounts in the machine first: Skills, Artifacts, Files and memory stores under `/mnt`. This matters when the process is the first command of a session, or the first after the machine slept or was replaced. Files that are the same stay as they are for the processes that use them.

When the mounts cannot be put in place, the process is not started and the call says why.

Config changes: none.
