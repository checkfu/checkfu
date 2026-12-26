# A run request ends when its message leaves the queue

`POST /v1/sessions/{id}/runs` with `wait` now answers as soon as its waiting message is taken back or dropped. It no longer holds the request until `timeout_ms`.

A message that was taken back answers `409` with the code `message_cancelled`. A dropped message answers `409` with the code `admission_timeout`, as before.

Breaking: a run request whose message is taken back while it waits answers `409` with the code `message_cancelled`, where it answered `404` with the code `resource_not_found`. A `404` now means that the session itself is gone. If you check for the `404`, check for `message_cancelled` too.

Config changes: none
