# A create says when its session did not take the first messages

When you send a create again with the same `Idempotency-Key` and the session cannot take its first messages, the answer is now the refusal: the session has ended, has too many waiting messages, or its workspace is paused. An Automation step whose message is refused fails with the same reason.

A refused create with several first messages may already have delivered some of them. Send it again with the same `Idempotency-Key`: each message is delivered once.

Config changes: none.
