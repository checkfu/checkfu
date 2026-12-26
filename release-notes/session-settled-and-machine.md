# A session says whether it is finished and what its machine is doing

`GET /v1/sessions/{id}` has two new fields. `settled` is true when nothing more happens until someone acts: no turn runs or is about to start, no subagent session runs, and no background process runs. `machine` says whether the session's machine is asleep or awake, or that this is not known. For an awake one, `reason` is `command`, `background_process` or `idle_timer`, and `sleeps_at` is when it stops if no more work reaches it. Reading a session does not wake its machine or keep it up. Lists leave both fields out.

Config changes: none.
