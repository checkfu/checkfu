# The error code session_queue_full is registered and documented

`session_queue_full` (`429`) means a session already has the most messages that may wait behind its running turn. The error reference lists it. The API answers with it once queued messages can be listed and cancelled.

Config changes: none
