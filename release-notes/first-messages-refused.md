# A create says when its session did not take the first messages

When you send a create again with the same `Idempotency-Key` and the session cannot take its first messages, the answer is now the refusal: the session has ended, waits for an action, has too many waiting messages, or its workspace is paused. The create answers as created only when the session has the messages. An Automation step whose message is refused fails with the same reason.

Config changes: none.
