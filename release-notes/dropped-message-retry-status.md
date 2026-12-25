# A dropped message no longer reads as the end of its Session

A message that waits an hour for a running slot is dropped with a `session.error` of type `admission_timeout`. Its `retry_status` is now `exhausted`, because the Session stays open and takes new messages. `terminal` means that a Session ended.

Breaking: the `session.error` (`admission_timeout`) of a dropped message has `retry_status.type` `exhausted`, where it had `terminal`, and no `session.status_idle` follows it. A client that stopped waiting on `terminal` must end its wait for that message on the error itself.

Config changes: none.
