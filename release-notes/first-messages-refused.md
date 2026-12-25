# A create says when its session did not take the first messages

When a session cannot take the first messages of its create, the answer is now the refusal: the session has ended, has too many waiting messages, or its workspace is paused. This holds for a create that is sent for the first time and for one sent again with the same `Idempotency-Key`. An Automation step whose message is refused fails with the same reason.

When the workspace is paused just after the session was created, the answer names the session and says how to go on once the workspace is resumed.

A refused create with several first messages may already have delivered some of them. Send it again with the same `Idempotency-Key`: each message is delivered once.

Config changes: none.
