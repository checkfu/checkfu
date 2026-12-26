# A Session's machine state is told also when it starts early or cannot be read

- A machine that starts ahead of the Agent's first command is `awake` with the reason `command`.
- When the state of the machine cannot be read, `machine` is `{"state": "unreadable"}`. It is left out for a Session that never used a machine.
- The description of `asleep` now says that a machine which was lost, and not stopped, comes back from its last save without later changes.

Config changes: none.
