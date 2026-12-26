# A create says when its session did not take the first messages

When a session cannot take the first messages of its create, the answer is now the refusal: the session has ended, has too many waiting messages, or its workspace is paused. This holds for a create that is sent for the first time and for one sent again with the same `Idempotency-Key`. An Automation step whose message is refused fails with the same reason.

When the workspace is paused just after the session was created, the answer names the session and says how to go on once the workspace is resumed.

A refused create with several first messages may already have delivered some of them. Send it again with the same `Idempotency-Key`: each message is delivered once.

Breaking: `POST /v1/sessions` with `initial_events`, sent for the first time or again with the same `Idempotency-Key`, answers with the refusal, such as 409, when the session cannot take those messages, where it answered as if they had been delivered. Handle the refusal. If the session has ended, start a new one with a new key. For the other reasons, such as a paused workspace or too many waiting messages, send the same request with the same key again once the reason is gone: each message is delivered once.

Config changes: none.
