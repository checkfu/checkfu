# Session webhooks name their turn

`session.status_run_started`, `session.status_idled` and `session.outputs_recorded` now carry `data.turn`, the number of the turn they are about. A receiver can handle a turn once by session and turn, also when deliveries arrive late or out of order. `session.status_terminated` carries it when a turn ended the session, and leaves it out when the session was archived.

Config changes: none
