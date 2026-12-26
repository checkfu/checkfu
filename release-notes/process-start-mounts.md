# A background process finds the mounted folders from the start

`process_start`, and a process started over the API, now put the session's mounts in the machine first when it does not have them yet: Skills, Artifacts, Files and memory stores under `/mnt`. This matters when the process is the first command of a session, or the first after the machine slept or was replaced. Mounts that are already there are left as they are for the processes that use them.

When the mounts cannot be put in place, the process is not started. The agent's call says why; over the API the start answers `503`.

Config changes: none.
