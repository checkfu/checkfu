# A turn belongs to the person whose message started it

This now also holds after an earlier message was dropped from the queue because it waited too long for a running slot. The dropped message stays in the Session's events with its own sender, and no longer counts as part of the next turn. Messages dropped before the upgrade are corrected when their Session is next used, unless a later turn has already started. Runs that are already recorded do not change.

`GET /v1/sessions/{session_id}/runs` no longer lists a dropped message as a queued run. `POST /v1/sessions/{session_id}/runs` answers `409` with the code `admission_timeout` when its message was dropped, and `404` as before when the message was taken back or the Session deleted.

The settings a run was sent with, such as its output schema, no longer stay for the next turn when its message is dropped, or is taken back while nothing else waits.

Config changes: none.
