# A Session says that it is settled during an upgrade from v0.0.9

For up to a day after an upgrade, a Session's workspace can still run the code of v0.0.9, which cannot tell what its machine is doing. Reading such a Session now answers `settled` from its turns, its waiting messages and its subagent Sessions, and leaves out `machine`. A background process that still runs in that machine is not counted until its workspace runs the new code. Services are listed as before.

v0.0.9 itself had no `settled` and no `machine` in this answer.

Config changes: none.
