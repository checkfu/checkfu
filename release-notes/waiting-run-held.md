# A waiting run answers when an earlier turn holds it

`POST /v1/sessions/{id}/runs` with `wait: true` now answers as soon as a refusal or a spend stop holds the queue, also when messages of another sender wait before it. The run comes back `queued` with `held_by`; before, that answer came only when `timeout_ms` ran out. `settled` on `GET /v1/sessions/{id}` is no longer true when a turn starts while the session is read.

Config changes: none.
