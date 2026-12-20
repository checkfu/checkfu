# A scheduled message has no turn until it is sent

The receipt of a `user.message` with `scheduled_for`, and its row in `GET /v1/sessions/{id}/inputs`, now give `turn: null`. Before, they gave the session's turn at scheduling time, but the message runs as whatever turn comes next when its time arrives, so that number often belonged to another run. Messages waiting behind the running turn keep their turn.

Config changes: none
