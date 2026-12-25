# A dropped message no longer reads as the end of its Session

A message that waits an hour for a running slot is dropped with a `session.error` of type `admission_timeout`. Its `retry_status` is now `exhausted`, because the Session stays open and takes new messages. `terminal` means that a Session ended.

Config changes: none.
